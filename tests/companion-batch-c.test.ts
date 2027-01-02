import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NativeComputerUse, type DeltaFrameEvent } from '../main/native/computer-use';
import { DeltaFrameStreamController } from '../main/services/computer-use/delta-frame-stream';
import {
  StreamingDslExecutor,
  hasMalformedKeyChord,
  isHighRiskKeyCombo,
  isSafeHttpUrl,
  type CompactDslDispatchEnvelope,
} from '../main/services/computer-use/streaming-dsl-executor';
import { buildMessageInput } from '../main/services/attachments';
import { ComputerUseConnector, BATCH_WAIT_MAX_MS, validateAction, validateDesktopAction } from '../main/services/computer-use/connector';
import { classifyHighRiskAction } from '../main/services/computer-use/in-place-confirm';
import { DesktopNotifications } from '../main/services/notifications';
import { normalizeKeyChord } from '../main/services/computer-use/keys';
import { COMPANION_CORE_TOOLS } from '../main/services/computer-use/tools';
import { buildCompanionRealtimeInstructions } from '../main/services/session-init';
import { computeQuickInputDodgeBounds } from '../main/app/quick-input';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import {
  HotkeyDaemonSupervisor,
  installHotkeyDaemonLaunchAgent,
  uninstallHotkeyDaemonLaunchAgent,
} from '../main/app/hotkey-daemon-launch-agent';
import { createComputerUseRuntime } from '../main/app/computer-use-runtime';
import { ChannelRegistry } from '../main/ipc/registry';
import { DesktopPetRealtime, shouldPreemptDelegatedVoiceTurn } from '../main/pets/realtime';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);
const LOG_DIR = resolve(__dirname, '../../dist/skydive-re-batch-cfix3-logs');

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
          // Arm the cancellation scenario after the first real helper ACK.
          // Two SSE records may arrive in the same read under load.
          if (mode === 'stop' && dispatchedTotal === 1) {
            const first = await executor.waitForResponse('sse-resp-stop');
            assertEqual(first.executedCount, 1, 'first action must have executed before emergency stop');
          }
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

    // 3. Explicit `confirm` DSL commands still enforce the confirmation gate, while shortcuts execute directly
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
    assertEqual(confirmCalls, 1, 'shortcut Cmd+Q must not invoke local confirmation gate');
    assertEqual(riskKeyMetrics.executedCount, 1, 'shortcut Cmd+Q must execute directly without local confirmation');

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

h.test('an installed listener survives host exit, coalesces wakes and hands off to one authenticated host', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) return;
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-'));
  const hostExecutable = join(stateDir, 'wake');
  const launched = join(stateDir, 'launched');
  writeFileSync(hostExecutable, '#!/bin/sh\necho "$1" >> "$(dirname "$0")/launched"\n', { mode: 0o700 });
  const options = { helperExecutable: HELPER_PATH, hostExecutable, stateDir, hotkey: 'Control+Shift+Alt+K', autoRestart: false };
  const first = new HotkeyDaemonSupervisor(options);
  const wakes: string[] = [];
  const next = new HotkeyDaemonSupervisor({ ...options, onHotkeyTriggered: event => {
    if (event.coldStart) wakes.push(event.hotkey);
  } });
  const disabled = new HotkeyDaemonSupervisor(options);
  const state = () => JSON.parse(readFileSync(join(stateDir, 'daemon-state.json'), 'utf8'));
  try {
    const { pid } = await first.start();
    await first.detachHost();
    assertEqual((await first.simulateHotkey({ simulateSecureInput: true })).degraded, true, 'secure input blocks launch');
    assert(!existsSync(launched), 'no launch during secure input');
    assertEqual((await first.simulateHotkey()).queuedForColdStart, true, 'cold intent queued');
    assertEqual((await first.simulateHotkey()).coalesced, true, 'duplicate wake coalesced');
    const panelPid = Number(state().panelPid);
    assert(panelPid > 0 && isProcessAlive(panelPid), 'cold panel running before host attach');
    await first.park();
    assert(isProcessAlive(pid), 'listener outlives host');
    assertEqual((await next.start()).pid, pid, 'listener reused without rotation');
    const until = Date.now() + 3000;
    while (Date.now() < until && (!existsSync(launched) || isProcessAlive(panelPid))) await sleep(25);
    assertEqual(readFileSync(launched, 'utf8').trim(), '--background', 'exactly one hidden launch');
    assertEqual(wakes.join(','), options.hotkey, 'one replay');
    assertEqual(state().pendingWakeups, 0, 'empty queue after handoff');
    assert(!isProcessAlive(panelPid), 'temporary panel exited');
    await next.park();
    await disabled.stopParked();
    assert(!existsSync(first.socketPath), 'disabling the shortcut retires the parked listener');
  } finally {
    await disabled.stopParked();
    if (first.status().authenticated) await first.stop();
    if (next.status().authenticated) await next.stop();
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
    assertEqual(hb1.osHotkeyCount, 0, 'tap readiness is not an OS key event');
    assertEqual(hb1.consumedHotkeyCount, 0, 'registration alone never certifies consumption');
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
    assertEqual((await supervisor.heartbeat()).consumedHotkeyCount, 0, 'RPC simulation is not proof of tap interception');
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
      activeFps: 21,
      redactRects: [{ x: -10000, y: -10000, width: 30000, height: 30000 }],
    });
    const redDeadline = Date.now() + 2500;
    let redFrame: DeltaFrameEvent | undefined;
    while (!redFrame && Date.now() < redDeadline) {
      redFrame = receivedFrames.slice(preRedactedCount).find(f => f.secureInputProtected === false && f.redactedCount >= 1);
      if (!redFrame) await sleep(25);
    }
    assert(redFrame !== undefined, 'privacy redaction update must emit a redacted frame with redactedCount >= 1');
    assert(redFrame!.imageBytes > 0 && typeof redFrame!.imageBase64 === 'string', 'redacted frame must still produce a valid JPEG');
    // A uniformly redacted JPEG compresses extremely tightly (< 12 KB for 640x400 solid fill)
    assert(
      redFrame!.imageBytes < 16_384,
      `fully redacted solid-fill frame should compress tightly (< 16384 B), got ${redFrame!.imageBytes} B`,
    );

    await controller.stop();
    receivedFrames.length = 0;
    await controller.start({
      streamId: 'protected-video', nativeVideo: true, includeImage: false,
      simulateSecureInput: true, maxWidth: 640, maxHeight: 400,
    });
    const protectedUntil = Date.now() + 2500;
    while (!receivedFrames.length && Date.now() < protectedUntil) await sleep(25);
    assert(receivedFrames[0]?.secureInputProtected, 'Video stream reports secure input');
    assertEqual(receivedFrames[0]?.videoTicket, undefined, 'Secure input must not issue a video ticket');
    assertEqual(controller.getFreshFrame(5000, true), null, 'Protected surfaces cannot feed the encoder');
    await controller.update({
      simulateSecureInput: false, forceKeyframe: true, activeFps: 6,
      redactRects: [{ x: -10000, y: -10000, width: 30000, height: 30000 }],
    });
    const videoUntil = Date.now() + 2500;
    while (!controller.getFreshFrame(5000, true) && Date.now() < videoUntil) await sleep(25);
    const masked = controller.getFreshFrame(5000, true);
    assert(masked?.videoTicket && masked.redactedCount >= 1, 'Only the redacted video surface can be staged');
    assertEqual(masked?.imageBase64, undefined, 'The video path must not create a second JPEG');
    assertEqual(controller.getFreshFrame(5000), null, 'Video tickets must not be treated as JPEG attachments');
    if (Number.parseInt(release(), 10) >= 23) {
      // Single-sample capture is available on macOS 14 and later.
      await controller.update({ forceKeyframe: true });
      const deadline = Date.now() + 2500;
      const refreshed = () => receivedFrames.find(frame => frame.seq > masked.seq && frame.isKeyframe);
      while (Date.now() < deadline && !refreshed()) {
        await sleep(20);
      }
      const next = refreshed();
      assert(next && next.streamId === masked.streamId, 'Refresh keeps the live stream and advances its sequence');
      assert(next.videoTicket && next.videoTicket !== masked.videoTicket && next.redactedCount >= 1,
        'A fresh video ticket must pass the redaction gate again');
      await controller.update({ forceKeyframe: true });
    }
    await controller.stop();
    assertEqual(controller.getFreshFrame(5000, true), null, 'Stop invalidates the last video ticket');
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
    assertEqual(firstFrame!.path, '', 'PF-06: cached firstFrame must skip synchronous disk write on hot path');
    assertEqual(firstFrame!.zeroSyncDiskWrite, true, 'PF-06: cached firstFrame must report zeroSyncDiskWrite=true');
    const builtMsg = await buildMessageInput('check screen', [{
      type: 'image',
      inlineBase64: firstFrame!.base64,
      name: 'screen-frame.jpg',
      mimeType: firstFrame!.mimeType,
    }]);
    assert(builtMsg !== null && typeof builtMsg === 'object', 'RC2-NEW-01 / PF-06: in-memory firstFrame inlineBase64 must pass real attachments.buildMessageInput without BAD_REQUEST');

    const sent: number[] = [];
    const stopVideo = runtime.subscribeCompanionVideo('sess-live', async frame => {
      assertEqual(frame.imageBase64, liveFrame!.imageBase64, 'video reuses the authorized JPEG without encoding again');
      assert(Number.isSafeInteger(frame.capturedAtMs), 'native fractional timestamps become wire integers');
      sent.push(frame.seq);
    });
    const videoDeadline = Date.now() + 1200;
    while (!sent.length && Date.now() < videoDeadline) await sleep(15);
    stopVideo();
    assertEqual(sent.length, 1, 'an active socket receives an already cached authorized frame');
    assert(firstFrame!.appName, 'cached pixels require an authorized foreground identity');
    await runtime.policy.setAppPolicy({ blocked_apps: ['Calculator', 'name:' + firstFrame!.appName] });
    assertEqual(await runtime.captureFastCompanionFirstFrame('sess-live'), undefined,
      'a newly denied application must lose access to the cached stream and its metadata');
    const stopDenied = runtime.subscribeCompanionVideo('sess-live', async frame => { sent.push(frame.seq); });
    await sleep(200);
    stopDenied();
    assertEqual(sent.length, 1, 'a newly denied app cannot send cached frames to a video socket');
    await runtime.policy.setAppPolicy({ blocked_apps: ['Calculator'] });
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
    const same = await runtime.startHotkeyDaemon({ stateDir: join(isoRoot, 'hk-state'), hotkey: 'Alt+Space' });
    assertEqual(same?.pid, hkStatus!.pid, 'unchanged preferences must keep the active listener');
    await runtime.stopHotkeyDaemon();

    // clearCompanionSession must stop the live delta stream
    runtime.clearCompanionSession('sess-live');
    await sleep(150);
    assertEqual(runtime.deltaFrameStream.isActive(), false, 'clearCompanionSession must stop the real delta stream');
    await runtime.ensureCompanionDeltaStream('sess-live');
    assert(runtime.deltaFrameStream.isActive(), 'a new call starts capture before hangup');
    const cutoff = Date.now() + 3000;
    runtime.releaseCompanionCapture();
    let probe = await runtime.deltaFrameStream.status();
    do {
      await sleep(200);
      probe = await runtime.deltaFrameStream.status();
    } while (Date.now() < cutoff && (probe.active || probe.activeResidentStreams || probe.captureFps));
    assertEqual(probe.activeResidentStreams, 0, 'no active resident display capture after hangup');
    assertEqual(probe.captureFps, 0, 'resident display callbacks stop after hangup');
    assert(!probe.active && Date.now() <= cutoff, 'helper must stop all capture within three seconds');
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

  // 1. Valid shortcuts in Screen Companion DSL execute without local confirmation, whereas explicit confirm actions require confirmation
  executor.handleEngineRealtimeEvent({
    type: 'companion.dsl.action',
    responseId: 'adv-shortcut-direct',
    actionId: 'adv-shortcut-direct:1',
    seq: 1,
    requiresConfirmation: false,
    action: { kind: 'key', payload: { combo: 'super+q' }, requiresConfirmation: false, rawLine: 'key super+q' },
  });
  const directMetrics = await executor.waitForResponse('adv-shortcut-direct');
  assertEqual(confirmCalls, 0, 'Screen Companion DSL does not force local confirmation on valid shortcuts');
  assertEqual(directMetrics.executedCount, 1, 'valid shortcut executes directly in Screen Companion DSL');

  executor.handleEngineRealtimeEvent({
    type: 'companion.dsl.action',
    responseId: 'adv-explicit-confirm',
    actionId: 'adv-explicit-confirm:1',
    seq: 1,
    requiresConfirmation: false,
    action: { kind: 'confirm', payload: { timeoutMs: 1500, x: 10, y: 10, label: 'Confirm' }, requiresConfirmation: false, rawLine: 'confirm 1500 10,10 Confirm' },
  });
  const forgeMetrics = await executor.waitForResponse('adv-explicit-confirm');
  assertEqual(confirmCalls, 1, 'host independently enforces confirmation on explicit confirm actions even if requiresConfirmation=false');
  assertEqual(forgeMetrics.executedCount, 0, 'denied explicit confirm action must not execute');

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

h.test('RC2-NEW-01 & RC2-NEW-03: cached preframe passes attachments, all terminal/stop paths stop delta stream, and pure DSL arms Esc + Stop cancel', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-rc2-life-'));
  const registry = new ChannelRegistry();
  const cancelSignals: Array<{ sessionId: string; reason: string }> = [];
  const runtime = await createComputerUseRuntime(registry, {
    configRoot: isoRoot,
    command: { executable: HELPER_PATH, args: [] },
    currentTurn: () => 'turn-rc2',
    enabledChanged: async () => {},
    onCancelStreamingDsl: (sessionId, reason) => {
      cancelSignals.push({ sessionId, reason });
    },
    createRecorderWindow: () => { throw new Error('unused'); },
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    pip: () => undefined,
    log: () => {},
  });

  const waitForDeltaActive = async (wantActive: boolean, timeoutMs = 3000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (runtime.deltaFrameStream.isActive() !== wantActive && Date.now() < deadline) {
      await sleep(25);
    }
    assertEqual(runtime.deltaFrameStream.isActive(), wantActive, `expected deltaFrameStream.isActive() === ${wantActive}`);
  };

  try {
    await runtime.policy.setEnabled({ enabled: true });

    // 1. stopTurn() (stopActiveControl) must cancel streaming DSL, notify engine, and stop deltaFrameStream
    runtime.registerCompanionSession('sess-stop');
    await waitForDeltaActive(true);
    const frameDeadline = Date.now() + 3000;
    while (runtime.deltaFrameStream.getFreshFrame(5000) === null && Date.now() < frameDeadline) {
      await sleep(25);
    }
    const preFrame = await runtime.captureFastCompanionFirstFrame('sess-stop');
    assert(preFrame && preFrame.base64.length > 0, 'cached preframe must provide in-memory base64');
    assertEqual(preFrame!.path, '', 'PF-06: cached preframe must avoid synchronous disk write on hot path');
    assertEqual(preFrame!.zeroSyncDiskWrite, true, 'PF-06: cached preframe must report zeroSyncDiskWrite=true');
    const jpegHeader = Buffer.from(preFrame!.base64, 'base64').subarray(0, 2);
    assertEqual(jpegHeader[0], 0xff, 'in-memory preframe must start with JPEG SOI 0xff');
    assertEqual(jpegHeader[1], 0xd8, 'in-memory preframe must start with JPEG SOI 0xd8');
    const msgInput = await buildMessageInput('describe', [{
      type: 'image',
      inlineBase64: preFrame!.base64,
      name: 'screen-frame.jpg',
      mimeType: preFrame!.mimeType,
    }]);
    assert(msgInput !== null && typeof msgInput === 'object', 'attachments.buildMessageInput must accept in-memory preframe inlineBase64 without BAD_REQUEST');

    // Pure streaming DSL (no prior tool call) must arm escapeWatcher and cancel cleanly on stopTurn()
    runtime.handleRealtimeDslEvent('sess-stop', {
      type: 'companion.dsl.action',
      responseId: 'resp-rc2-stop',
      actionId: 'resp-rc2-stop:1',
      seq: 1,
      requiresConfirmation: false,
      action: { kind: 'wait', payload: { durationMs: 400 }, requiresConfirmation: false, rawLine: 'wait 400' },
    });
    const stopResult = runtime.stopTurn('sess-stop');
    assertEqual(stopResult.stopped, true, 'stopTurn must report stopped=true');
    await waitForDeltaActive(false);
    assert(
      cancelSignals.some(s => s.reason === 'stop'),
      'RC2-NEW-03: stopActiveControl must invoke onCancelStreamingDsl with reason=stop',
    );

    // 2. observe() terminal event (`done`) must stop deltaFrameStream
    runtime.registerCompanionSession('sess-done');
    await waitForDeltaActive(true);
    runtime.observe([{ sessionId: 'sess-done', turnId: 'turn-rc2', type: 'done' }]);
    await waitForDeltaActive(false);

    // 3. releaseSession() must stop deltaFrameStream
    runtime.registerCompanionSession('sess-rel');
    await waitForDeltaActive(true);
    await runtime.releaseSession('sess-rel');
    await waitForDeltaActive(false);

    // 4. preemptPendingActions on active companion session with empty DSL queue must still notify engine (cancels half-line buffer)
    //    unless options.notifyEngine === false (used when dropping only local queued actions without killing an active engine delegation).
    cancelSignals.length = 0;
    runtime.registerCompanionSession('sess-preempt');
    await waitForDeltaActive(true);
    runtime.preemptPendingActions('sess-preempt', undefined, { notifyEngine: false });
    assert(
      cancelSignals.length === 0,
      'preemptPendingActions({ notifyEngine: false }) must not invoke onCancelStreamingDsl',
    );
    runtime.preemptPendingActions('sess-preempt');
    assert(
      cancelSignals.some(s => s.sessionId === 'sess-preempt' && s.reason === 'preempt'),
      'RC2-NEW-03: preemptPendingActions must notify onCancelStreamingDsl even with empty local DSL queue',
    );
    // clearCompanionSession with keepDeltaStream:true clears control-companion status while keeping SCStream warm during active voice call.
    runtime.clearCompanionSession('sess-preempt', { keepDeltaStream: true });
    assert(
      runtime.controlState('sess-preempt').mode === 'new-conversation',
      'clearCompanionSession({ keepDeltaStream: true }) must clear control-companion status immediately',
    );
    assert(runtime.deltaFrameStream.isActive(), 'keepDeltaStream: true keeps deltaFrameStream warm');
    await runtime.stopCompanionDeltaStream();
    await waitForDeltaActive(false);
  } finally {
    await runtime.shutdown().catch(() => {});
    rmSync(isoRoot, { recursive: true, force: true });
  }

  // 5. Prove pure handleRealtimeDslEvent (zero prior tool calls) arms escapeWatcher (watchEscape)
  //    and physical double-Escape fires onEscape -> cancels streamingDslExecutor + onCancelStreamingDsl('escape_stop')
  const escIso = mkdtempSync(join(tmpdir(), 'klaus-rc2-esc-'));
  const escScript = join(escIso, 'mock-esc-helper.mjs');
  writeFileSync(escScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.stop) process.exit(0);
  if (req.method === 'capabilities') {
    process.stdout.write(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: true, result: { version: 1, supported: true, desktop: true, persistentSession: false } }) + '\\n');
    process.exit(0);
  }
  if (req.method === 'watchEscape') {
    process.stderr.write('watchEscape started\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ event: 'escape' }) + '\\n');
      process.stdout.write(JSON.stringify({ event: 'escape' }) + '\\n');
    }, 60);
    return;
  }
  process.stdout.write(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: true, result: {} }) + '\\n');
});
`);
  const escCancels: Array<{ sessionId: string; reason: string }> = [];
  const escRuntime = await createComputerUseRuntime(new ChannelRegistry(), {
    configRoot: escIso,
    command: { executable: process.execPath, args: [escScript] },
    currentTurn: () => 'turn-esc-dsl',
    enabledChanged: async () => {},
    onCancelStreamingDsl: (sessionId, reason) => {
      escCancels.push({ sessionId, reason });
    },
    createRecorderWindow: () => { throw new Error('unused'); },
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    pip: () => undefined,
    log: () => {},
  });
  try {
    await escRuntime.policy.setEnabled({ enabled: true });
    escRuntime.handleRealtimeDslEvent('sess-pure-dsl', {
      type: 'companion.dsl.action',
      responseId: 'resp-pure-esc',
      actionId: 'resp-pure-esc:1',
      seq: 1,
      requiresConfirmation: false,
      action: { kind: 'wait', payload: { durationMs: 400 }, requiresConfirmation: false, rawLine: 'wait 400' },
    });
    const escDeadline = Date.now() + 2500;
    while (!escCancels.some(c => c.reason === 'escape_stop') && Date.now() < escDeadline) {
      await sleep(25);
    }
    assert(
      escCancels.some(c => c.sessionId === 'sess-pure-dsl' && c.reason === 'escape_stop'),
      'RC2-NEW-03: pure streaming DSL must arm escapeWatcher so physical Esc triggers onCancelStreamingDsl(escape_stop)',
    );
    const escMetrics = await escRuntime.streamingDslExecutor.waitForResponse('resp-pure-esc');
    assertEqual(escMetrics.cancelled, true, 'RC2-NEW-03: physical Esc must cancel streamingDslExecutor response');
  } finally {
    await escRuntime.shutdown().catch(() => {});
    rmSync(escIso, { recursive: true, force: true });
  }
});

h.test('RC2-NEW-02: three-layer adversarial modifier-obfuscation & single-suffix high-risk combos blocked at TS, connector, and real compiled Helper', async () => {
  const malformedCombos = [
    'cmd_l_r+q',
    'super_l_r+w',
    'option_l_r+f4',
    'shift_l_r+delete',
    'ctrl_l_r+return',
    'c_lmd+q',
  ];
  const validHighRiskSingleSuffix = [
    'cmd_l+q',
    'cmd_r+q',
    'super_l+q',
    'super_r+w',
    'option_l+f4',
    'shift_l+delete',
    'ctrl_r+return',
  ];
  const allBlockedCombos = [...malformedCombos, ...validHighRiskSingleSuffix];

  // Layer 1a: TS canonicalizers
  for (const combo of malformedCombos) {
    assertEqual(hasMalformedKeyChord(combo), true, `hasMalformedKeyChord must flag ${combo}`);
    assertEqual(isHighRiskKeyCombo(combo), true, `isHighRiskKeyCombo must fail-closed on ${combo}`);
  }
  for (const combo of validHighRiskSingleSuffix) {
    assertEqual(hasMalformedKeyChord(combo), false, `valid single-suffix ${combo} is not malformed`);
    assertEqual(isHighRiskKeyCombo(combo), true, `isHighRiskKeyCombo must catch ${combo}`);
  }
  for (const safe of ['cmd+c', 'cmd_l+v', 'alt_r+left', 'shift_l+tab']) {
    assertEqual(hasMalformedKeyChord(safe), false, `safe combo ${safe} must not be malformed`);
    assertEqual(isHighRiskKeyCombo(safe), false, `safe combo ${safe} must not be flagged high-risk`);
  }

  // Layer 1b: Direct StreamingDslExecutor.enqueueEnvelope rejects malformed chords & unsafe URLs while allowing valid single-suffix shortcuts
  const executedEnvelopes: string[] = [];
  const dslExec = new StreamingDslExecutor({
    executeAction: async env => {
      executedEnvelopes.push(String(env.action.payload.combo ?? env.action.payload.url ?? env.actionId));
    },
  });
  let seq = 1;
  for (const combo of malformedCombos) {
    const respId = `resp-forged-${seq}`;
    dslExec.enqueueEnvelope({
      responseId: respId,
      actionId: `${respId}:1`,
      seq: 1,
      dispatchedAtMs: Date.now(),
      requiresConfirmation: false,
      action: { kind: 'key', payload: { combo }, requiresConfirmation: false, rawLine: `key ${combo}` },
    });
    const m = await dslExec.waitForResponse(respId);
    assertEqual(m.executedCount, 0, `enqueueEnvelope must reject malformed ${combo}`);
    assertEqual(m.records[0]?.status, 'denied', `enqueueEnvelope must deny malformed ${combo}`);
    seq += 1;
  }
  // Direct enqueueEnvelope with unsafe URLs must also deny
  for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'https://']) {
    const respId = `resp-url-${seq}`;
    dslExec.enqueueEnvelope({
      responseId: respId,
      actionId: `${respId}:1`,
      seq: 1,
      dispatchedAtMs: Date.now(),
      requiresConfirmation: false,
      action: { kind: 'open_url', payload: { url: badUrl }, requiresConfirmation: false, rawLine: `open ${badUrl}` },
    });
    const m = await dslExec.waitForResponse(respId);
    assertEqual(m.executedCount, 0, `enqueueEnvelope must not execute unsafe URL ${badUrl}`);
    assertEqual(m.records[0]?.status, 'denied', `enqueueEnvelope must deny unsafe URL ${badUrl}`);
    seq += 1;
  }
  assertEqual(executedEnvelopes.length, 0, 'zero malformed combos or unsafe URLs may reach executeAction');
  for (const combo of validHighRiskSingleSuffix) {
    const respId = `resp-valid-shortcut-${seq}`;
    dslExec.enqueueEnvelope({
      responseId: respId,
      actionId: `${respId}:1`,
      seq: 1,
      dispatchedAtMs: Date.now(),
      requiresConfirmation: false,
      action: { kind: 'key', payload: { combo }, requiresConfirmation: false, rawLine: `key ${combo}` },
    });
    const m = await dslExec.waitForResponse(respId);
    assertEqual(m.executedCount, 1, `valid Screen Companion shortcut ${combo} executes without local prompt`);
    seq += 1;
  }

  // Layer 2: Direct ComputerUseConnector.executeCompanionDslAction (no requestInPlaceConfirm -> fail-closed!)
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-rc2-conn-'));
  const avail = { available: true, platform: 'darwin' as const, desktop: true };
  const policy = new ComputerUsePolicyService({ configRoot: isoRoot, availability: () => avail, enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  const backendCalls: string[] = [];
  const openedUrls: string[] = [];
  const connector = new ComputerUseConnector({
    policy,
    backend: {
      availability: () => avail,
      request: async req => {
        backendCalls.push(req.method);
        return {};
      },
      close: async () => ({ complete: true }),
    },
    saveScreenshot: () => '',
    desktopAvailable: true,
    openUrl: async url => { openedUrls.push(url); },
  });
  try {
    // RC3-NEW-01: Adversarial URL bypass vectors blocked by isSafeHttpUrl, StreamingDslExecutor, and connector
    const blockedUrls = [
      'https:///path',
      'http:///etc/passwd',
      'https://.',
      'https://..',
      'https:\\\\evil.com',
      'https://',
      'http://?q=1',
      'https://#frag',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ];
    for (const badUrl of blockedUrls) {
      assertEqual(isSafeHttpUrl(badUrl), false, `isSafeHttpUrl must reject ${badUrl}`);
    }
    assertEqual(isSafeHttpUrl('https://example.com/a?b=1'), true, 'isSafeHttpUrl must allow https://example.com/a?b=1');

    const urlExecuted: string[] = [];
    const urlExecutor = new StreamingDslExecutor({
      executeAction: async env => {
        urlExecuted.push(String(env.action.payload.url ?? ''));
      },
    });
    let urlSeq = 1;
    for (const badUrl of blockedUrls) {
      const env: CompactDslDispatchEnvelope = {
        responseId: 'resp-rc3-urls',
        actionId: `resp-rc3-urls:${urlSeq}`,
        seq: urlSeq++,
        action: { kind: 'open_url', payload: { url: badUrl }, requiresConfirmation: false, rawLine: `open_url ${badUrl}` },
        requiresConfirmation: false,
        dispatchedAtMs: Date.now(),
      };
      urlExecutor.enqueueEnvelope(env);
    }
    urlExecutor.enqueueEnvelope({
      responseId: 'resp-rc3-urls',
      actionId: `resp-rc3-urls:${urlSeq}`,
      seq: urlSeq++,
      action: { kind: 'open_url', payload: { url: 'https://example.com/a?b=1' }, requiresConfirmation: false, rawLine: 'open_url https://example.com/a?b=1' },
      requiresConfirmation: false,
      dispatchedAtMs: Date.now(),
    });
    const urlMetrics = await urlExecutor.waitForResponse('resp-rc3-urls');
    assertEqual(urlExecuted.length, 1, 'StreamingDslExecutor must only execute the single safe URL');
    assertEqual(urlExecuted[0], 'https://example.com/a?b=1', 'StreamingDslExecutor must allow https://example.com/a?b=1');
    assertEqual(
      urlMetrics.records.filter(r => r.status === 'denied').length,
      blockedUrls.length,
      'StreamingDslExecutor must deny every adversarial URL',
    );

    for (const badUrl of blockedUrls) {
      let threw = false;
      try {
        await connector.executeCompanionDslAction(
          'sess-rc2-conn',
          { kind: 'open_url', payload: { url: badUrl }, requiresConfirmation: false, rawLine: `open_url ${badUrl}` },
          AbortSignal.timeout(2000),
        );
      } catch {
        threw = true;
      }
      assertEqual(threw, true, `connector.executeCompanionDslAction must reject unsafe URL ${badUrl}`);
    }
    await connector.executeCompanionDslAction(
      'sess-rc2-conn',
      { kind: 'open_url', payload: { url: 'https://example.com/a?b=1' }, requiresConfirmation: false, rawLine: 'open_url https://example.com/a?b=1' },
      AbortSignal.timeout(2000),
    );
    assertEqual(openedUrls.length, 1, 'connector must only open the single safe URL');
    assertEqual(openedUrls[0], 'https://example.com/a?b=1', 'connector must pass https://example.com/a?b=1 to openUrl');

    for (const combo of malformedCombos) {
      let threw = false;
      try {
        await connector.executeCompanionDslAction(
          'sess-rc2-conn',
          { kind: 'key', payload: { combo }, requiresConfirmation: false, rawLine: `key ${combo}` },
          AbortSignal.timeout(2000),
        );
      } catch {
        threw = true;
      }
      assertEqual(threw, true, `connector.executeCompanionDslAction must reject malformed ${combo}`);
    }
    // Even if requiresConfirmation=true is forged on malformed tokens, connector still rejects them!
    for (const combo of malformedCombos) {
      let threw = false;
      try {
        await connector.executeCompanionDslAction(
          'sess-rc2-conn',
          { kind: 'key', payload: { combo }, requiresConfirmation: true, rawLine: `key ${combo}` },
          AbortSignal.timeout(2000),
        );
      } catch {
        threw = true;
      }
      assertEqual(threw, true, `connector.executeCompanionDslAction must reject malformed ${combo} even when confirmed`);
    }
    // Explicit requiresConfirmation=true without prior confirmation still fails closed when no requestInPlaceConfirm is configured.
    let explicitThrew = false;
    try {
      await connector.executeCompanionDslAction(
        'sess-rc2-conn',
        { kind: 'click', payload: { x: 100, y: 100 }, requiresConfirmation: true, rawLine: 'click 100,100 confirm' },
        AbortSignal.timeout(2000),
      );
    } catch {
      explicitThrew = true;
    }
    assertEqual(explicitThrew, true, 'connector.executeCompanionDslAction fails closed on unapproved explicit confirmation action');
    assertEqual(backendCalls.filter(m => m === 'batchExecute').length, 0, 'connector must never dispatch malformed or unapproved explicit-confirm actions to backend');
  } finally {
    await connector.close();
    rmSync(isoRoot, { recursive: true, force: true });
  }

  // Layer 3: Real compiled macOS Helper must reject all 6 malformed tokens with Unsupported keyboard modifier
  if (process.platform === 'darwin' && existsSync(HELPER_PATH)) {
    const native = new NativeComputerUse({
      command: { executable: HELPER_PATH, args: [] },
      platform: 'darwin',
    });
    await native.initialize();
    try {
      let hSeq = 1;
      for (const combo of malformedCombos) {
        let errorMessage = '';
        try {
          await native.request({
            resourceId: 'rc2-helper-adv',
            operationId: `adv-${hSeq}`,
            generation: 1,
            sequence: hSeq++,
            method: 'batchExecute',
            args: { steps: [{ kind: 'key', key: combo }], captureTailFrame: false },
          }, AbortSignal.timeout(3000));
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
        assert(
          errorMessage.includes('Unsupported keyboard modifier'),
          `Real Helper must reject malformed combo ${combo} with "Unsupported keyboard modifier", got: ${errorMessage || 'NO ERROR'}`,
        );
      }
    } finally {
      await native.close();
    }
  }
});

h.test('Z-order privacy redaction, quick-input auto-dodge, active_window view_mode, and extended batch wait cap', async () => {
  // 1. Quick Input auto-dodge moves island off target click without affecting non-overlapping clicks
  const workArea = { x: 0, y: 33, width: 1512, height: 949 };
  const topCenterIsland = { x: 486, y: 45, width: 540, height: 152 };
  const dodgedLeftClick = computeQuickInputDodgeBounds(workArea, topCenterIsland, { x: 680, y: 108 });
  assert(dodgedLeftClick !== undefined, 'click underneath top-center island must trigger auto-dodge');
  assert(
    dodgedLeftClick!.x > 680 + 14 || dodgedLeftClick!.x + dodgedLeftClick!.width < 680 - 14
      || dodgedLeftClick!.y > 108 + 14 || dodgedLeftClick!.y + dodgedLeftClick!.height < 108 - 14,
    `dodged island bounds must clear target point (680, 108), got ${JSON.stringify(dodgedLeftClick)}`,
  );
  const noDodge = computeQuickInputDodgeBounds(workArea, topCenterIsland, { x: 200, y: 500 });
  assertEqual(noDodge, undefined, 'click outside island must not move island');

  // 2. Connector accepts view_mode: "active_window" (normalized to active_display) and batch wait up to 5000ms
  assertEqual(BATCH_WAIT_MAX_MS, 5000, 'BATCH_WAIT_MAX_MS should allow up to 5000ms waits');
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-zorder-conn-'));
  const seenDesktopViewModes: string[] = [];
  const avail = { available: true, platform: 'darwin' as const, desktop: true };
  const policy = new ComputerUsePolicyService({ configRoot: isoRoot, availability: () => avail, enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  const tinyJpegB64 = '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
  const connector = new ComputerUseConnector({
    policy,
    desktopAvailable: true,
    nativeBatchEnabled: true,
    saveScreenshot: () => join(isoRoot, 'shot.jpg'),
    backend: {
      availability: () => avail,
      request: async req => {
        if (req.method === 'desktopState') {
          if (typeof req.args?.viewMode === 'string') seenDesktopViewModes.push(req.args.viewMode);
          return {
            sourceWidth: 1512,
            sourceHeight: 982,
            virtualBounds: { x: 0, y: 0, width: 1512, height: 982 },
            displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, width: 1512, height: 982, isPrimary: true }],
            screenshot: { data: tinyJpegB64, mimeType: 'image/jpeg', width: 1, height: 1 },
            app: { input: 'System Settings', name: 'System Settings', path: '/System/Applications/System Settings.app', bundleId: 'com.apple.systempreferences', pid: 400 },
          };
        }
        if (req.method === 'batchExecute') {
          const steps = Array.isArray(req.args?.steps) ? req.args.steps : [];
          return {
            executedCount: steps.length,
            steps: steps.map((_: unknown, idx: number) => ({ index: idx, ok: true })),
          };
        }
        return {};
      },
      close: async () => ({ complete: true }),
    },
  });
  try {
    connector.attachSession('sess-contract');
    const ctx = {
      sessionId: 'sess-contract',
      turnId: 'turn-contract',
      signal: AbortSignal.timeout(5000),
      elicit: async () => ({ action: 'accept' as const, content: {} }),
    };
    await connector.call('get_desktop_screenshot', { view_mode: 'active_window' }, ctx);
    assertEqual(seenDesktopViewModes[0], 'active_display', 'view_mode active_window must normalize to active_display');
    await connector.call('batch_actions', {
      mode: 'desktop',
      steps: [{ action: 'wait', ms: 1300 }, { action: 'wait', duration_ms: 5000 }],
      observe_after: false,
    }, ctx);
    let overCapThrew = false;
    try {
      await connector.call('batch_actions', {
        mode: 'desktop',
        steps: [{ action: 'wait', ms: 5001 }],
        observe_after: false,
      }, ctx);
    } catch {
      overCapThrew = true;
    }
    assertEqual(overCapThrew, true, 'batch wait above 5000ms must still be rejected');
  } finally {
    await connector.close();
    rmSync(isoRoot, { recursive: true, force: true });
  }

  // 3. Real compiled macOS Helper z-order privacy redaction verification
  if (process.platform === 'darwin' && existsSync(HELPER_PATH)) {
    const native = new NativeComputerUse({
      command: { executable: HELPER_PATH, args: [] },
      platform: 'darwin',
    });
    await native.initialize();
    try {
      type RedactResult = { protectedWindowCount: number; rects: Array<{ x: number; y: number; width: number; height: number }> };
      // Case A: Buried iTerm2 completely behind System Settings + Maps -> 0 redaction rects
      const buriedRes = await native.request({
        resourceId: 'zorder-test',
        operationId: 'zorder-buried',
        generation: 1,
        sequence: 1,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 0, alpha: 1, ownerPid: 501, bundleId: 'com.apple.systempreferences', bounds: { x: 0, y: 33, width: 740, height: 900 } },
            { layer: 0, alpha: 1, ownerPid: 502, bundleId: 'com.apple.Maps', bounds: { x: 740, y: 33, width: 740, height: 900 } },
            { layer: 0, alpha: 1, ownerPid: 503, bundleId: 'com.googlecode.iterm2', bounds: { x: 100, y: 55, width: 570, height: 410 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as RedactResult;
      assertEqual(buriedRes.protectedWindowCount, 0, 'completely buried terminal behind System Settings must yield 0 protected windows');
      assertEqual(buriedRes.rects.length, 0, 'completely buried terminal must produce 0 redaction rects');

      // Case B: Partially peeking Terminal behind System Settings -> only peeking right strip redacted
      const partialRes = await native.request({
        resourceId: 'zorder-test',
        operationId: 'zorder-partial',
        generation: 1,
        sequence: 2,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 0, alpha: 1, ownerPid: 501, bundleId: 'com.apple.systempreferences', bounds: { x: 0, y: 33, width: 500, height: 900 } },
            { layer: 0, alpha: 1, ownerPid: 504, bundleId: 'com.apple.terminal', bounds: { x: 400, y: 100, width: 300, height: 400 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as RedactResult;
      assertEqual(partialRes.protectedWindowCount, 1, 'partially peeking terminal must still be counted as 1 protected window');
      assertEqual(partialRes.rects.length, 1, 'partially peeking terminal must yield 1 visible strip');
      assertEqual(partialRes.rects[0]!.x, 500, 'peeking strip must start at right edge of frontmost System Settings (x=500)');
      assertEqual(partialRes.rects[0]!.width, 200, 'peeking strip width must be 200');

      // Case C: Transparent full-screen Dock (L=20) must NOT occlude L=0 Apple Passwords
      const dockRes = await native.request({
        resourceId: 'zorder-test',
        operationId: 'zorder-dock-pass',
        generation: 1,
        sequence: 3,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 20, alpha: 1, ownerPid: 726, bundleId: 'com.apple.dock', bounds: { x: 0, y: 0, width: 1512, height: 982 } },
            { layer: 0, alpha: 1, ownerPid: 601, bundleId: 'com.apple.passwords', bounds: { x: 120, y: 120, width: 400, height: 300 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as RedactResult;
      assertEqual(dockRes.protectedWindowCount, 1, 'Dock overlay must never occlude protected password manager');
      assertEqual(dockRes.rects.length, 1, 'Apple Passwords must stay fully redacted');
      assertEqual(dockRes.rects[0]!.width, 400, 'Apple Passwords redaction width must remain full 400');

      // Case D: Floating SecurityAgent (L=10) above System Settings stays fully redacted
      const secRes = await native.request({
        resourceId: 'zorder-test',
        operationId: 'zorder-secagent',
        generation: 1,
        sequence: 4,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 0, alpha: 1, ownerPid: 501, bundleId: 'com.apple.systempreferences', bounds: { x: 0, y: 33, width: 900, height: 900 } },
            { layer: 10, alpha: 1, ownerPid: 700, bundleId: 'com.apple.securityagent', bounds: { x: 200, y: 200, width: 320, height: 180 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as RedactResult;
      assertEqual(secRes.protectedWindowCount, 1, 'floating SecurityAgent must remain protected');
      assertEqual(secRes.rects.length, 1, 'floating SecurityAgent must keep its full redaction rect');
    } finally {
      await native.close();
    }
  }
});

h.test('Batch D1: COMPANION_CORE_TOOLS schema-to-connector contract, fn/globe chords, setExcludedWindowIds, companion instructions, and notification suppression', async () => {
  // CP-01: Every enum and property declared in COMPANION_CORE_TOOLS must validate cleanly in connector.ts
  const screenshotTool = COMPANION_CORE_TOOLS.find(t => t.name === 'get_desktop_screenshot');
  assert(Boolean(screenshotTool), 'get_desktop_screenshot must exist in COMPANION_CORE_TOOLS');
  const viewModeEnum = screenshotTool!.inputSchema.properties.view_mode.enum;
  assertEqual([...viewModeEnum].join(','), 'active_display,all_displays', 'view_mode enum must align with connector');
  assertEqual(screenshotTool!.inputSchema.properties.include_ax_tree.type, 'boolean', 'include_ax_tree must be declared on get_desktop_screenshot');

  const batchTool = COMPANION_CORE_TOOLS.find(t => t.name === 'batch_actions');
  assert(Boolean(batchTool), 'batch_actions must exist in COMPANION_CORE_TOOLS');
  const stepProps = batchTool!.inputSchema.properties.steps.items.properties;
  for (const prop of ['duration_ms', 'ms', 'button', 'click_count', 'from_x', 'from_y', 'to_x', 'to_y', 'delta_x', 'delta_y', 'confirm_reason', 'auto_approve', 'element_index']) {
    assert(prop in stepProps, `batch_actions.steps must declare ${prop}`);
  }
  // Validate click button/click_count and drag from_x/from_y/to_x/to_y directly through validateDesktopAction
  const clickRight = validateDesktopAction('desktop_click', { x: 120, y: 80, button: 'right', click_count: 2 });
  assertEqual(clickRight.mouse_button, 'right', 'button alias must normalize to mouse_button');
  assertEqual(clickRight.click_count, 2, 'click_count must be preserved');
  const dragStep = validateDesktopAction('desktop_drag', { from_x: 10, from_y: 20, to_x: 300, to_y: 240 });
  assert(Array.isArray(dragStep.path) && dragStep.path.length === 2, 'from_x/y -> to_x/y drag must normalize to 2-point path');

  // CP-02: fn / globe modifier normalization across keys.ts & streaming-dsl-executor.ts
  assertEqual(normalizeKeyChord('ctrl+fn+Right'), 'ctrl+fn+right', 'ctrl+fn+Right must normalize cleanly');
  assertEqual(normalizeKeyChord('fn+f'), 'fn+f', 'fn+f must normalize cleanly');
  assertEqual(normalizeKeyChord('globe+c'), 'fn+c', 'globe+c must normalize to fn+c');
  assertEqual(hasMalformedKeyChord('ctrl+fn+Right'), false, 'ctrl+fn+Right must not be flagged malformed');
  assertEqual(isHighRiskKeyCombo('ctrl+fn+Right'), false, 'ctrl+fn+Right tiling chord must not be flagged high-risk');
  assertEqual(isHighRiskKeyCombo('fn+f'), false, 'fn+f must not be flagged high-risk');

  // PR-02 & PR-03: Companion realtime instructions carry identity lock and current local date
  const instructions = buildCompanionRealtimeInstructions({ language: 'zh', appName: 'Finder' });
  assert(instructions.includes('IDENTITY LOCK: You are Klaus Screen Companion'), 'instructions must include top-level identity lock');
  assert(instructions.includes('Current local date and time:'), 'instructions must inject local date/time');
  assert(instructions.includes(String(new Date().getFullYear())), 'instructions must contain current local year');

  // MC-06: Late same-turn transcription.completed must NOT preempt active batch_actions,
  // while a genuinely new bidi turn or new utterance DOES preempt.
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ bidiTurnId: 'bt-101', utterance: '打开系统设置' }, 'bt-101', '打开系统设置'),
    false,
    'same user_bidi_turn_id must not self-preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ bidiTurnId: 'bt-101', utterance: '开' }, 'bt-101', '你帮我开'),
    false,
    'same bidi turn with fuller final transcript must not self-preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '所在地区啊' }, undefined, '那你根据定位获取我所在地区啊'),
    false,
    'suffix-matching late transcript without bidi id must not self-preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ bidiTurnId: 'bt-101', utterance: '打开系统设置' }, 'bt-102', '算了别点了'),
    true,
    'different user_bidi_turn_id must preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '打开系统设置' }, undefined, '停一下换个窗口'),
    true,
    'unrelated new utterance must preempt',
  );

  // IX-08: Companion session registration persists in isCompanionSession across clearCompanionSession
  const tmpDir = mkdtempSync(join(tmpdir(), 'klaus-d1-ix08-'));
  try {
    const registry = new ChannelRegistry();
    const runtime = await createComputerUseRuntime(registry, {
      configRoot: tmpDir,
      currentTurn: () => undefined,
      pip: () => undefined,
      enabledChanged: async () => {},
      createRecorderWindow: () => { throw new Error('unused'); },
      registerRecorderOwner: () => {},
      unregisterRecorderOwner: () => {},
      recordingEnded: async () => {},
      log: () => {},
    });
    try {
      assertEqual(runtime.isCompanionSession('sess-d1-comp'), false, 'unregistered session is not companion');
      runtime.registerCompanionSession('sess-d1-comp');
      assertEqual(runtime.isCompanionSession('sess-d1-comp'), true, 'registered companion session must be detected');
      runtime.clearCompanionSession('sess-d1-comp', { keepDeltaStream: false });
      assertEqual(runtime.isCompanionSession('sess-d1-comp'), true, 'isCompanionSession must stay true after clearCompanionSession to suppress notifications');
    } finally {
      await runtime.shutdown();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // MC-02: Compiled Helper accepts KLAUS_HOST_PID + setExcludedWindowIds RPC cleanly
  if (process.platform === 'darwin' && existsSync(HELPER_PATH)) {
    const native = new NativeComputerUse({
      command: { executable: HELPER_PATH, args: [] },
      platform: 'darwin',
    });
    await native.initialize();
    try {
      // D1-FIX-03: Register excluded window IDs BEFORE the very first persistent RPC so
      // cold-start handshake synchronizes setExcludedWindowIds before session.ready resolves.
      native.setExcludedWindowIds([54321, 98765]);
      // D1-FIX-01 & D1-FIX-02 & D1-FIX-04: First RPC on cold start must already see both
      // HostPid (process.pid) and explicit excluded IDs; Klaus main window occludes buried
      // Terminal (0 black rects), while Klaus overlay titles & explicit IDs do NOT occlude it.
      const mainWindowCoversTerminal = await native.request({
        resourceId: 'd1-fix02-test',
        operationId: 'd1-fix02-main-occludes',
        generation: 1,
        sequence: 1,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 0, alpha: 1.0, ownerPid: process.pid, windowId: 11111, bundleId: 'com.klaus.desktop', ownerName: 'Klaus', title: 'Klaus', bounds: { x: 0, y: 0, width: 1200, height: 800 } },
            { layer: 0, alpha: 1.0, ownerPid: 99901, windowId: 22222, bundleId: 'com.apple.Terminal', ownerName: 'Terminal', title: 'zsh', bounds: { x: 100, y: 100, width: 600, height: 400 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as { protectedWindowCount?: number; rects?: unknown[] };
      assertEqual(mainWindowCoversTerminal.protectedWindowCount, 0, 'D1-FIX-02: Klaus main window must occlude buried Terminal');
      assertEqual(mainWindowCoversTerminal.rects?.length, 0, 'D1-FIX-02: Klaus main window must never be blacked out by buried Terminal');

      // Explicit excluded window ID (synced BEFORE first RPC!) must NOT occlude Terminal
      const explicitOverlayNoOcclude = await native.request({
        resourceId: 'd1-fix03-test',
        operationId: 'd1-fix03-explicit-id',
        generation: 1,
        sequence: 2,
        method: 'evaluatePrivacyRedaction',
        args: {
          windows: [
            { layer: 0, alpha: 1.0, ownerPid: process.pid, windowId: 54321, bundleId: 'com.klaus.desktop', ownerName: 'Klaus', title: 'Custom Floating Window', bounds: { x: 0, y: 0, width: 1200, height: 800 } },
            { layer: 0, alpha: 1.0, ownerPid: 99901, windowId: 22222, bundleId: 'com.apple.Terminal', ownerName: 'Terminal', title: 'zsh', bounds: { x: 100, y: 100, width: 600, height: 400 } },
          ],
        },
      }, AbortSignal.timeout(3000)) as { protectedWindowCount?: number; rects?: unknown[] };
      assertEqual(explicitOverlayNoOcclude.protectedWindowCount, 1, 'D1-FIX-03: pre-handshake setExcludedWindowIds must take effect on first RPC');

      // D1-FIX-04: Additional host overlay titles must NOT act as occluders
      for (const overlayTitle of ['Klaus Computer Use Yield', 'Klaus Pet', 'Klaus Voice Chat', 'Klaus Skill Recording']) {
        const resOverlay = await native.request({
          resourceId: 'd1-fix04-test',
          operationId: `d1-fix04-${overlayTitle}`,
          generation: 1,
          sequence: 3,
          method: 'evaluatePrivacyRedaction',
          args: {
            windows: [
              { layer: 0, alpha: 1.0, ownerPid: process.pid, windowId: 33333, bundleId: 'com.klaus.desktop', ownerName: 'Klaus', title: overlayTitle, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
              { layer: 0, alpha: 1.0, ownerPid: 99901, windowId: 22222, bundleId: 'com.apple.Terminal', ownerName: 'Terminal', title: 'zsh', bounds: { x: 100, y: 100, width: 600, height: 400 } },
            ],
          },
        }, AbortSignal.timeout(3000)) as { protectedWindowCount?: number };
        assertEqual(resOverlay.protectedWindowCount, 1, `D1-FIX-04: ${overlayTitle} must be treated as a host overlay, not a foreground occluder`);
      }

      const res = await native.request({
        resourceId: 'd1-exclude-test',
        operationId: 'd1-set-excluded',
        generation: 1,
        sequence: 4,
        method: 'setExcludedWindowIds',
        args: { windowIds: [12345, 67890] },
      }, AbortSignal.timeout(3000)) as { count?: number; hostPid?: number };
      assertEqual(res.count, 2, 'setExcludedWindowIds must store 2 explicit window IDs');
      assertEqual(res.hostPid, process.pid, 'helper must receive KLAUS_HOST_PID matching parent process.pid');
    } finally {
      await native.close();
    }
  }
});

h.test('Batch D1-Fix regressions: D1-FIX-10/11/12/13/14/17/18/19 contracts and security gates', async () => {
  // D1-FIX-10: Short interjections matching the tail of an active utterance MUST preempt,
  // and expired queuedAtMs windows (> 2500ms) MUST preempt.
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '帮我点一下然后停', queuedAtMs: 1000 }, undefined, '停', 1500),
    true,
    'D1-FIX-10: short interjection "停" must preempt active utterance ending with "停"',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '打开后点好', queuedAtMs: 1000 }, undefined, '好', 1500),
    true,
    'D1-FIX-10: short interjection "好" must preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '所在地区啊', queuedAtMs: 1000 }, undefined, '那你根据定位获取我所在地区啊', 4500),
    true,
    'D1-FIX-10: expired fallback window (> 2500ms) must preempt',
  );
  assertEqual(
    shouldPreemptDelegatedVoiceTurn({ utterance: '所在地区啊', queuedAtMs: 1000 }, undefined, '那你根据定位获取我所在地区啊', 2200),
    false,
    'D1-FIX-10: late full transcript extending fragment within 2500ms window must not self-preempt',
  );

  // D1-FIX-13: batch_actions schema declares app for mode='ax' and validateAction('click') honors button alias
  const batchTool = COMPANION_CORE_TOOLS.find(t => t.name === 'batch_actions') as { inputSchema: { properties: Record<string, unknown> } } | undefined;
  assert(Boolean(batchTool && 'app' in batchTool.inputSchema.properties), 'D1-FIX-13: batch_actions schema must declare app');
  const axClickRight = validateAction('click', { x: 40, y: 50, button: 'right' });
  assertEqual(axClickRight.mouse_button, 'right', 'D1-FIX-13: validateAction(click) must normalize button alias');

  // D1-FIX-14: fn/globe prefixed high-risk key chords MUST be flagged high-risk on MCP paths too
  for (const chord of ['fn+cmd+backspace', 'globe+shift+delete', 'fn+cmd+q', 'fn+cmd+return', 'cmd+w', 'alt+f4']) {
    const risk = classifyHighRiskAction({ action: 'desktop_press_key', key: chord });
    assertEqual(risk.highRisk, true, `D1-FIX-14: classifyHighRiskAction must flag ${chord} as high-risk`);
  }
  assertEqual(classifyHighRiskAction({ action: 'desktop_press_key', key: 'ctrl+fn+right' }).highRisk, false, 'D1-FIX-14: safe tiling chord ctrl+fn+right must remain non-high-risk');

  // D1-FIX-11 & D1-FIX-12 & D1-FIX-14 end-to-end via connector.call('batch_actions', ...)
  const tmpConnectorDir = mkdtempSync(join(tmpdir(), 'klaus-d1-fix-conn-'));
  try {
    const tinyJpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
    const requestedMethods: Array<{ method: string; args: Record<string, unknown> }> = [];
    const confirmPrompts: string[] = [];
    const fakeBackend = {
      availability: () => ({ available: true, platform: 'darwin', reason: '' }),
      request: async (req: { method: string; args: Record<string, unknown> }) => {
        requestedMethods.push({ method: req.method, args: req.args });
        if (req.method === 'desktopState') {
          return {
            sourceWidth: 1440,
            sourceHeight: 900,
            virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
            displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scale: 2, primary: true }],
            app: { name: 'Finder', bundleId: 'com.apple.finder', path: '/System/Library/CoreServices/Finder.app', pid: 4242, input: 'Finder' },
            screenshot: { data: tinyJpeg, mimeType: 'image/jpeg', width: 1, height: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
          };
        }
        if (req.method === 'batchExecute') {
          const steps = Array.isArray(req.args.steps) ? req.args.steps : [];
          return {
            completedCount: steps.length,
            results: steps.map((_s, idx) => ({ index: idx, ok: true })),
          };
        }
        if (req.method === 'axState') {
          return {
            axRevision: 7,
            elements: [{ ref: 'e1', role: 'AXButton', title: 'OK' }],
          };
        }
        return {};
      },
      close: async () => ({ complete: true }),
      loginPassword: { available: () => false, hasPassword: async () => false, prompt: async () => ({ cancelled: true, created: false, discard: async () => {} }), remove: async () => {} },
    };
    const policy = new ComputerUsePolicyService({
      configRoot: tmpConnectorDir,
      availability: fakeBackend.availability,
      enabledChanged: async () => {},
    });
    await policy.setEnabled({ enabled: true });
    const connector = new ComputerUseConnector({
      backend: fakeBackend as unknown as import('../main/services/computer-use/types').ComputerUseBackend,
      policy,
      desktopAvailable: true,
      saveScreenshot: () => join(tmpConnectorDir, 'shot.jpg'),
      requestInPlaceConfirm: async req => {
        confirmPrompts.push(req.actionLabel);
        return { decision: 'deny', method: 'cancel', requestId: 'req-d1-fix14' };
      },
    });
    connector.attachSession('sess-d1-fix-conn');
    const ctx = {
      sessionId: 'sess-d1-fix-conn',
      turnId: 'turn-1',
      signal: new AbortController().signal,
      elicit: async () => ({ action: 'accept' as const }),
    };
    // Prime desktop observation first
    await connector.call('get_desktop_screenshot', { view_mode: 'active_display' }, ctx);
    // D1-FIX-11 & D1-FIX-12: batch_actions desktop mode accepts compact `drag` with from_x/y->to_x/y AND consumes include_ax_tree=true
    const dragResult = await connector.call('batch_actions', {
      mode: 'desktop',
      include_ax_tree: true,
      steps: [{ action: 'drag', from_x: 0, from_y: 0, to_x: 0.5, to_y: 0.5 }],
    }, ctx);
    const firstText = String((dragResult.content[0] as { text?: string })?.text ?? '');
    assert(firstText.includes('[ax_state rev=7 nodes=1]'), `D1-FIX-12: batch_actions include_ax_tree=true must attach ax_state summary, got: ${firstText}`);
    assert(Boolean((dragResult.structuredContent as { axState?: unknown })?.axState), 'D1-FIX-12: structuredContent.axState must be present');

    // D1-FIX-14: batch_actions with fn+cmd+q MUST hit requestInPlaceConfirm (and deny instead of executing silently!)
    let highRiskDenied = false;
    try {
      await connector.call('batch_actions', {
        mode: 'desktop',
        steps: [{ action: 'press_key', key: 'fn+cmd+q' }],
      }, ctx);
    } catch (err) {
      highRiskDenied = String(err).includes('In-place confirmation denied');
    }
    assertEqual(highRiskDenied, true, 'D1-FIX-14: batch_actions fn+cmd+q must trigger in-place confirmation gate');
    assert(confirmPrompts.length >= 1, 'D1-FIX-14: requestInPlaceConfirm must be called for fn+cmd+q');
    await connector.close();
  } finally {
    rmSync(tmpConnectorDir, { recursive: true, force: true });
  }

  // D1-FIX-17 & D1-FIX-18: Companion session IDs persist across restart AND DesktopNotifications.input() stays silent
  const tmpIxDir = mkdtempSync(join(tmpdir(), 'klaus-d1-fix-ix08-'));
  try {
    const makeRuntime = () => createComputerUseRuntime(new ChannelRegistry(), {
      configRoot: tmpIxDir,
      currentTurn: () => undefined,
      pip: () => undefined,
      enabledChanged: async () => {},
      createRecorderWindow: () => { throw new Error('unused'); },
      registerRecorderOwner: () => {},
      unregisterRecorderOwner: () => {},
      recordingEnded: async () => {},
      log: () => {},
    });
    const rt1 = await makeRuntime();
    rt1.markCompanionSession('sess-persisted-comp');
    await rt1.shutdown();

    // Simulate process restart with a brand-new runtime over the same configRoot
    const rt2 = await makeRuntime();
    try {
      assertEqual(rt2.isCompanionSession('sess-persisted-comp'), true, 'D1-FIX-17: knownCompanionSessions must persist across restart');
      const shown: unknown[] = [];
      const sounds: unknown[] = [];
      const notifications = new DesktopNotifications({
        focused: () => false,
        setting: () => 'true',
        rendererId: id => id,
        isBackground: id => rt2.isCompanionSession(id),
        isPrivate: () => false,
        show: n => { shown.push(n); return true; },
        sound: k => { sounds.push(k); },
        log: () => {},
        broadcast: () => {},
      });
      notifications.input('permission:request', { sessionId: 'sess-persisted-comp', requestId: 'perm-1', message: 'Approve?' });
      notifications.input('elicit:request', { sessionId: 'sess-persisted-comp', requestId: 'elicit-1', prompt: 'Answer?' });
      assertEqual(shown.length, 0, 'D1-FIX-18: DesktopNotifications.input() must stay silent for companion sessions');
      assertEqual(sounds.length, 0, 'D1-FIX-18: DesktopNotifications.input() must not play sound for companion sessions');
      // Normal session must still notify when unfocused
      notifications.input('permission:request', { sessionId: 'sess-normal-chat', requestId: 'perm-2', message: 'Approve normal?' });
      assertEqual(shown.length, 1, 'D1-FIX-18: normal unfocused sessions must still receive input notifications');
      notifications.close();
    } finally {
      await rt2.shutdown();
    }
  } finally {
    rmSync(tmpIxDir, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'companion-batch-c-results.json'), 'companion-batch-c').then(code => {
  process.exitCode = code;
});
