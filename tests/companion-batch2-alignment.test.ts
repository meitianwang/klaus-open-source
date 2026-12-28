import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from './harness';
import { DesktopPetRealtime } from '../main/pets/realtime';
import { evaluatePrivacyProtection } from '../main/services/computer-use/privacy-guard';
import { ComputerUseSessionArchive } from '../main/services/computer-use/session-archive';
import {
  ComputerUseTaskLedger,
  CRASH_RECOVERY_PAUSE_REASON,
} from '../main/services/computer-use/task-ledger';
import { desktopSnapshot, snapshot, validateDesktopAction } from '../main/services/computer-use/connector';

const h = new Harness();

const TINY_JPEG_1X1_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

h.test('DesktopPetRealtime invokes onAfterStopPrewarm after clean hangup and increments counter', async () => {
  const prewarmed: Array<{ authMode?: string; modelProviderId?: string }> = [];
  const methods: string[] = [];
  const realtime = new DesktopPetRealtime({
    owns: () => true,
    visible: () => true,
    availability: async () => ({ available: true, protocol: 'public', transcriptSource: 'peer' }),
    prepare: async () => ({
      sessionId: 'sess-1',
      engineId: 'eng-1',
      authMode: 'codex',
      modelProviderId: 'openai',
      protocol: 'public',
    }),
    request: async (method): Promise<Record<string, string | boolean>> => {
      methods.push(method);
      if (method === 'session/realtimeStart') {
        return { callId: 'call-1', answerSdp: 'v=0\r\n', protocol: 'public', transcriptSource: 'peer' };
      }
      return { ok: true };
    },
    emit: () => {},
    onAfterStopPrewarm: info => { prewarmed.push(info); },
  });

  await realtime.negotiate(1, { requestId: 'req-1', offerSdp: 'v=0\r\n', microphoneMuted: false, speakerMuted: false });
  await realtime.end(1, { requestId: 'req-1', generation: 1 });

  assert.equal(realtime.postStopPrewarmCount(), 1);
  assert.deepEqual(prewarmed, [{ authMode: 'codex', modelProviderId: 'openai' }]);
  assert.ok(methods.includes('session/realtimeStop'));
  await realtime.close();
});

h.test('privacy guard blocks macOS SecurityAgent, LocalAuthentication, UserNotificationCenter, and 18 browsers private titles', () => {
  for (const bundleId of [
    'com.apple.SecurityAgent',
    'com.apple.LocalAuthenticationRemoteService',
    'com.apple.UserNotificationCenter',
  ]) {
    const verdict = evaluatePrivacyProtection({ bundleId });
    assert.ok(verdict, `expected ${bundleId} to be blocked`);
  }
  for (const [bundleId, windowTitle] of [
    ['com.operasoftware.operagx', 'Bank - Gizli Pencere'],
    ['org.mozilla.librewolf', 'Docs - Privat surf'],
    ['com.naver.whale', 'Mail - 시크릿'],
    ['com.sigmaos.sigmaos.macos', 'Page (Private)'],
  ] as const) {
    const verdict = evaluatePrivacyProtection({ bundleId, windowTitle });
    assert.equal(verdict?.category, 'private_browser', `expected private browsing block for ${bundleId} / ${windowTitle}`);
  }
});

h.test('desktopSnapshot and snapshot preserve Batch 2 resident buffer, thumbnail strip, display switch, and AX compression metadata', () => {
  const ds = desktopSnapshot({
    app: { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', pid: 42 },
    screenshot: { data: TINY_JPEG_1X1_BASE64, mimeType: 'image/jpeg', width: 1, height: 1 },
    virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
    displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, isPrimary: true, isPointerDisplay: true }],
    sourceWidth: 1440,
    sourceHeight: 900,
    usedResidentBuffer: true,
    frameSequence: 17,
    frameAgeMs: 4.2,
    captureMs: 9.8,
    displayChanged: true,
    previousPointerDisplayId: 2,
    thumbnailStrip: { data: TINY_JPEG_1X1_BASE64, mimeType: 'image/jpeg', width: 220, height: 128, activeDisplayId: 1 },
  });
  assert.equal(ds.usedResidentBuffer, true);
  assert.equal(ds.frameSequence, 17);
  assert.equal(ds.displayChanged, true);
  assert.equal(ds.previousPointerDisplayId, 2);
  assert.equal(ds.thumbnailStrip?.activeDisplayId, 1);

  const app = { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', pid: 42 };
  const as = snapshot({
    app,
    windowId: 100,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    elements: [],
    axRevision: 5,
    axCompression: { rawNodeCount: 120, compressedNodeCount: 38, removedCount: 82, compressionRatio: 0.317 },
    axDiff: { revision: 5, incremental: true, changedCount: 3, removedCount: 1 },
    screenshot: { data: TINY_JPEG_1X1_BASE64, mimeType: 'image/jpeg', width: 1, height: 1 },
  }, app);
  assert.equal(as.axRevision, 5);
  assert.equal(as.axCompression?.removedCount, 82);
  assert.equal(as.axDiff?.incremental, true);
});

h.test('validateDesktopAction accepts symbolic:<name> hotkeys cleanly', () => {
  const validated = validateDesktopAction('desktop_press_key', { key: 'symbolic:Mission_Control' });
  assert.equal(validated.key, 'symbolic:mission_control');
});

h.test('ComputerUseTaskLedger persists hourly input stats and recovers crashed running tasks as paused on restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-ledger-test-'));
  try {
    let clock = 1_735_000_000_000;
    const ledger1 = new ComputerUseTaskLedger(dir, { now: () => clock });
    ledger1.recordTaskStart({ sessionId: 's-crash', turnId: 't-1', summary: 'Open Chrome', ownerPid: 999_999 });
    ledger1.recordTaskStart({ sessionId: 's-live', turnId: 't-2', summary: 'Live task', ownerPid: process.pid });
    ledger1.recordInputStat('batches', 2);
    ledger1.recordInputStat('clicks', 5);
    ledger1.close();

    clock += 10_000;
    const ledger2 = new ComputerUseTaskLedger(dir, { now: () => clock });
    const recovered = ledger2.reconcileCrashedTasks(pid => pid === process.pid);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.sessionId, 's-crash');
    assert.equal(recovered[0]?.status, 'paused');
    assert.equal(recovered[0]?.pauseReason, CRASH_RECOVERY_PAUSE_REASON);

    const tasks = ledger2.listTasks();
    assert.equal(tasks.find(t => t.sessionId === 's-live')?.status, 'running');
    const stats = ledger2.readHourlyStats();
    assert.equal(stats[0]?.batches, 2);
    assert.equal(stats[0]?.clicks, 5);
    ledger2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('ComputerUseSessionArchive delegates MP4 review segments to configured native videoRecorder when enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-archive-mp4-'));
  const calls: string[] = [];
  try {
    const archive = new ComputerUseSessionArchive(dir, {
      initialConfig: { enabled: true },
      videoRecorder: {
        start: async path => { calls.push(`start:${path.endsWith('.mp4')}`); },
        appendFrame: async () => { calls.push('frame'); },
        stop: async () => { calls.push('stop'); },
      },
    });
    const outPath = await archive.startVideoSegment('session-mp4', { width: 640, height: 360, fps: 5 });
    assert.ok(outPath?.endsWith('.mp4'));
    assert.equal(await archive.appendVideoFrame('session-mp4'), true);
    await archive.stopVideoSegment('session-mp4');
    assert.deepEqual(calls, ['start:true', 'frame', 'stop']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'companion-batch2-alignment-results.json'), 'companion-batch2-alignment').then(code => {
  process.exitCode = code;
});
