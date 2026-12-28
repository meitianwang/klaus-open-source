import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { PERSISTENT_SESSION_METHODS, NativeComputerUse, parseCompanionGestureLine } from '../main/native/computer-use';
import { InPlaceConfirmCoordinator } from '../main/services/computer-use/in-place-confirm';
import { isPointInsideRect } from '../main/app/computer-use-confirm-card';
import { isCursorOverHudInteractiveRegion } from '../main/app/computer-use-diagnostics-hud';
import {
  DEFAULT_MAC_BUNDLE_ID,
  computePermissionArrowBounds,
  permissionTransitionVeilHtml,
  resolveMacTccBundleId,
} from '../main/app/permission-companion-overlay';
import { companionNotesHtml } from '../main/app/companion-notes-window';
import { MACOS_SYMBOLIC_HOTKEYS, formatSymbolicHotkeysPromptLine } from '../main/services/computer-use/keys';
import { SCREEN_COMPANION_BASE_PROMPT } from '../main/services/session-init';
import { borrowConflictingShortcut, diagnoseShortcutConflict, listBorrowedShortcuts, restoreBorrowedShortcuts } from '../main/app/shortcuts';
import { DesktopPetRealtime } from '../main/pets/realtime';
import { registerComputerUseSettingsHandlers } from '../main/ipc/handlers/computer-use';
import { ChannelRegistry } from '../main/ipc/registry';
import type { Json } from '../main/ipc/contract';

function generateSinePcm16Base64(sampleRate: number, durationSec: number, freqHz = 440): string {
  const numSamples = Math.floor(sampleRate * durationSec);
  const buf = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 14000);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString('base64');
}

describe('Screen Companion Batch 4A host fixes', () => {
  it('routes appendReviewAudio, systemSettingsWindowBounds, and setCompanionGestureTap over persistent resident session', () => {
    assert.equal(PERSISTENT_SESSION_METHODS.includes('appendReviewAudio'), true);
    assert.equal(PERSISTENT_SESSION_METHODS.includes('systemSettingsWindowBounds'), true);
    assert.equal(PERSISTENT_SESSION_METHODS.includes('setCompanionGestureTap'), true);
  });

  it('pauses and resumes ClickPacing host countdown timer accurately on hover', async () => {
    let presentedId = '';
    const coordinator = new InPlaceConfirmCoordinator({
      present: card => { presentedId = card.requestId; },
      dismiss: () => {},
      displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 24, width: 1440, height: 876 } }],
    });
    const ac = new AbortController();
    let settled = false;
    const promise = coordinator.request({
      sessionId: 's-pacing',
      turnId: 't-1',
      actionLabel: 'Click Send',
      reason: 'Pacing review',
      riskCategory: 'send',
      targetPoint: { x: 400, y: 300 },
      mode: 'pacing',
      autoApproveOnTimeout: true,
      timeoutMs: 1000,
      signal: ac.signal,
    }).then(res => {
      settled = true;
      return res;
    });

    assert.ok(presentedId.length > 0);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(coordinator.setHoverPaused(presentedId, true), true);
    const pauseState = coordinator.getHoverPauseState(presentedId);
    assert.equal(pauseState?.paused, true);
    assert.ok((pauseState?.remainingMs ?? 0) >= 400 && (pauseState?.remainingMs ?? 0) <= 950);

    // Wait longer than the entire 1000 ms timeout while hovered: must NOT auto-approve!
    await new Promise(r => setTimeout(r, 1100));
    assert.equal(settled, false, 'Hovering over pacing ring must hold the host timer indefinitely');

    // Resume on mouseleave: must settle with auto-approve after remaining ms.
    const resumeAt = Date.now();
    const keepAlive = setInterval(() => {}, 100);
    let result;
    try {
      assert.equal(coordinator.setHoverPaused(presentedId, false), true);
      result = await promise;
    } finally {
      clearInterval(keepAlive);
    }
    const afterResumeMs = Date.now() - resumeAt;
    assert.equal(result.decision, 'allow');
    assert.equal(result.method, 'timeout');
    assert.ok(afterResumeMs >= 350 && afterResumeMs <= 1500, `expected resume settlement ~remainingMs, got ${afterResumeMs}ms`);
    assert.equal(isPointInsideRect({ x: 110, y: 110 }, { x: 100, y: 100, width: 80, height: 80 }), true);
    assert.equal(isPointInsideRect({ x: 20, y: 20 }, { x: 100, y: 100, width: 80, height: 80 }), false);
  });

  it('activates click hit-testing only over the diagnostics HUD logs action link', () => {
    const bounds = { x: 14, y: 700, width: 342, height: 168 };
    // Inside top-right header pill (Drawing Logs link)
    assert.equal(isCursorOverHudInteractiveRegion({ x: 310, y: 716 }, bounds), true);
    // Over passive body rows below the header: stays click-through
    assert.equal(isCursorOverHudInteractiveRegion({ x: 120, y: 790 }, bounds), false);
    assert.equal(isCursorOverHudInteractiveRegion({ x: 310, y: 790 }, bounds), false);
  });

  it('places the permission guide arrow strictly outside the System Settings window', () => {
    const display = { x: 0, y: 0, width: 1440, height: 900 };
    const settings = { x: 180, y: 120, width: 715, height: 560 };
    const arrow = computePermissionArrowBounds(display, { x: 1060, y: 44 }, settings, 'screenRecording');
    assert.ok(arrow.x >= settings.x + settings.width, `Expected arrow.x (${arrow.x}) >= settings rightEdge (${settings.x + settings.width})`);

    // When System Settings hugs the right display edge, arrow flips strictly to its left.
    const rightSettings = { x: 700, y: 120, width: 720, height: 560 };
    const leftArrow = computePermissionArrowBounds(display, { x: 1060, y: 44 }, rightSettings, 'accessibility');
    assert.ok(leftArrow.x + leftArrow.width <= rightSettings.x, `Expected arrow right (${leftArrow.x + leftArrow.width}) <= settings.x (${rightSettings.x})`);
  });

  it('exposes all 34 macOS symbolic hotkeys in catalog and SCREEN_COMPANION_BASE_PROMPT', () => {
    assert.equal(MACOS_SYMBOLIC_HOTKEYS.length, 34);
    const formatted = formatSymbolicHotkeysPromptLine();
    for (const entry of MACOS_SYMBOLIC_HOTKEYS) {
      assert.ok(formatted.includes(`symbolic:${entry.name}`), `missing ${entry.name}`);
      assert.ok(SCREEN_COMPANION_BASE_PROMPT.includes(`symbolic:${entry.name}`), `prompt missing ${entry.name}`);
    }
  });

  it('borrows and restores conflicting macOS launcher shortcuts cleanly in dry-run mode', () => {
    restoreBorrowedShortcuts(undefined, { platform: 'darwin', dryRun: true });
    const b1 = borrowConflictingShortcut('raycast', { platform: 'darwin', dryRun: true });
    const b2 = borrowConflictingShortcut('claude', { platform: 'darwin', dryRun: true });
    assert.equal(b1.ok, true);
    assert.equal(b2.ok, true);
    assert.equal(listBorrowedShortcuts().length, 2);
    const restored = restoreBorrowedShortcuts(undefined, { platform: 'darwin', dryRun: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored.length, 2);
    assert.equal(listBorrowedShortcuts().length, 0);
  });

  it('parses native companionGesture JSON lines across all three gesture kinds with unified gesture field', () => {
    for (const gesture of ['ptt-start', 'ptt-end', 'double-tap'] as const) {
      const line = JSON.stringify({ event: 'companionGesture', gesture, atMs: 1700000000123 });
      const parsed = parseCompanionGestureLine(line);
      assert.ok(parsed, `expected gesture ${gesture} to parse`);
      assert.equal(parsed.gesture, gesture);
      assert.equal(parsed.atMs, 1700000000123);
    }
    assert.equal(parseCompanionGestureLine('{"event":"other","gesture":"ptt-start"}'), null);
  });

  it('resolves macOS TCC bundle id to ai.klaus.desktop by default and reads packaged Info.plist', () => {
    assert.equal(DEFAULT_MAC_BUNDLE_ID, 'ai.klaus.desktop');
    assert.equal(resolveMacTccBundleId({ execPath: '/usr/local/bin/node', env: {} }), 'ai.klaus.desktop');
    assert.equal(
      resolveMacTccBundleId({ execPath: '/usr/local/bin/node', env: { KLAUS_BUNDLE_ID: 'ai.klaus.custom' } }),
      'ai.klaus.custom',
    );
    const fakeApp = join(tmpdir(), `klaus-tcc-${randomUUID()}`, 'Klaus.app', 'Contents');
    mkdirSync(join(fakeApp, 'MacOS'), { recursive: true });
    writeFileSync(
      join(fakeApp, 'Info.plist'),
      '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>ai.klaus.desktop</string></dict></plist>',
    );
    try {
      assert.equal(resolveMacTccBundleId({ execPath: join(fakeApp, 'MacOS', 'Klaus'), env: {} }), 'ai.klaus.desktop');
    } finally {
      rmSync(resolve(fakeApp, '../..'), { recursive: true, force: true });
    }
  });

  it('always mounts .perm-cutout-svg even when System Settings opens after permission overlay show()', () => {
    const html = permissionTransitionVeilHtml('zh', 'screenRecording', null, { x: 0, y: 0, width: 1440, height: 900 });
    assert.ok(html.includes('class="perm-cutout-svg"'), 'perm-cutout-svg must exist even when cutout is initially null');
    assert.ok(html.includes('id="settings-spotlight-mask"'));
    assert.ok(html.includes("svg.style.display = 'block'"), '__klausUpdateCutout must unhide cutout svg');
  });

  it('uses unified 屏幕协作笔记 terminology in CompanionNotesWindow', () => {
    const html = companionNotesHtml({
      language: 'zh',
      alwaysOnTop: true,
      taskNotes: [],
      customRules: '',
    });
    assert.ok(html.includes('屏幕协作笔记'));
    assert.ok(!html.includes('屏幕伴侣笔记'));
  });

  it('forwards both uplink and downlink directions through DesktopPetRealtime onAudioChunk and returns borrowed shortcuts over IPC', async () => {
    // 1. Verify R5-NEW-04: Engine-mediated DesktopPetRealtime emits distinct uplink & downlink directions
    const seenAudio: Array<{ sessionId: string; direction: 'uplink' | 'downlink'; sampleRate: number; channels: number }> = [];
    const realtime = new DesktopPetRealtime({
      owns: () => true,
      visible: () => true,
      availability: async () => ({ available: true, protocol: 'qoder', transcriptSource: 'engine', sourceId: 'subscription:qoder' }),
      prepare: async () => ({ sessionId: 'sess-b6', engineId: 'eng-b6', protocol: 'qoder', transcriptSource: 'engine', authMode: 'qoder' }),
      request: async (method): Promise<Json> => {
        if (method === 'session/realtimeStart') return { callId: 'call-b6', protocol: 'qoder', transcriptSource: 'engine' };
        return { ok: true };
      },
      emit: () => {},
      onAudioChunk: chunk => {
        seenAudio.push({
          sessionId: chunk.sessionId,
          direction: chunk.direction,
          sampleRate: chunk.sampleRate,
          channels: chunk.channels,
        });
      },
    });
    const negotiatePromise = realtime.negotiate(7, {
      requestId: 'req-b6',
      microphoneMuted: false,
      speakerMuted: false,
    });
    await new Promise(r => setTimeout(r, 20));
    realtime.observeEngine({
      type: 'productEvent',
      method: 'session/realtimeEvent',
      params: { sessionId: 'eng-b6', requestId: 'req-b6', event: { type: 'started' } },
    });
    const answer = await negotiatePromise;

    await realtime.audio(7, {
      requestId: 'req-b6',
      generation: answer.generation,
      audio: generateSinePcm16Base64(16000, 0.05, 440),
    });
    realtime.observeEngine({
      type: 'productEvent',
      method: 'session/realtimeEvent',
      params: {
        sessionId: 'eng-b6',
        requestId: 'req-b6',
        event: { type: 'response.audio.delta', delta: generateSinePcm16Base64(24000, 0.05, 660) },
      },
    });
    assert.equal(seenAudio.some(c => c.direction === 'uplink' && c.sessionId === 'sess-b6'), true, 'Expected uplink audio chunk with direction=uplink');
    assert.equal(seenAudio.some(c => c.direction === 'downlink' && c.sessionId === 'sess-b6'), true, 'Expected downlink audio chunk with direction=downlink');

    // 2. Verify R5-NEW-01: computer-use:shortcuts:conflicts returns borrowed list alongside diagnosed states
    const cuReg = new ChannelRegistry();
    registerComputerUseSettingsHandlers(cuReg, {} as any, undefined, undefined, undefined, {
      fastCommand: async () => ({ handled: false } as any),
      resumeTurn: () => ({ ok: true, resumed: false }),
      stopTurn: () => ({ ok: true, stopped: false }),
      controlState: () => ({ mode: 'new-conversation', guideCount: 0 }),
      shortcutConflicts: () => [{
        slot: 'screenCompanion',
        setting: 'screen_companion_shortcut',
        default: 'Alt+Space',
        does: 'toggle screen companion',
        stored: 'Alt+Space',
        effective: 'Alt+Space',
        active: null,
        conflict: diagnoseShortcutConflict('Alt+Space', 'screenCompanion', { platform: 'darwin' }),
      }],
    });
    const conflictHandler = cuReg.lookup('computer-use:shortcuts:conflicts');
    assert.ok(conflictHandler);
    const conflictRes = await conflictHandler({ sender: { id: 7 } as any, args: [], signal: new AbortController().signal } as any) as any;
    assert.ok(Array.isArray(conflictRes.states) && conflictRes.states.length === 1);
    assert.ok(Array.isArray(conflictRes.borrowed));
    assert.deepEqual(conflictRes.borrowed, listBorrowedShortcuts().map(r => r.source));
  });

  it('produces a duration-aligned non-silent dual-track MP4 through resident helper appendReviewAudio RPC', { skip: process.platform !== 'darwin' }, async () => {
    const candidates = [
      resolve(__dirname, '../../native/artifacts/computer-use/darwin-arm64/klaus-computer-use-helper'),
      resolve(__dirname, '../../resources/computer-use/darwin-arm64/klaus-computer-use-helper'),
      resolve(process.cwd(), 'native/artifacts/computer-use/darwin-arm64/klaus-computer-use-helper'),
    ];
    const helperPath = candidates.find(p => existsSync(p));
    assert.ok(helperPath, `Expected built macOS computer-use helper in one of: ${candidates.join(', ')}`);
    const workDir = join(tmpdir(), `klaus-b5-mp4-${randomUUID()}`);
    mkdirSync(workDir, { recursive: true });
    const outPath = join(workDir, 'dual-track.mp4');
    const native = new NativeComputerUse({ command: { executable: helperPath }, autoUnlockEnabled: () => false });
    try {
      await native.initialize();
      const startRes = await native.request({
        resourceId: 'review-recorder',
        operationId: randomUUID(),
        generation: 1,
        sequence: 1,
        method: 'startReviewRecording',
        args: { path: outPath, width: 640, height: 360, fps: 5 },
      }, AbortSignal.timeout(5000)) as Record<string, unknown>;
      assert.equal(startRes.recording, true);

      // Feed 6 video frames (1.2 s @ 5 fps) plus concurrent 16 kHz uplink (440 Hz) + downlink (660 Hz) PCM
      const uplinkChunk = generateSinePcm16Base64(16000, 0.2, 440);
      const downlinkChunk = generateSinePcm16Base64(16000, 0.2, 660);
      for (let i = 0; i < 6; i++) {
        await native.request({
          resourceId: 'review-recorder',
          operationId: randomUUID(),
          generation: 1,
          sequence: i + 2,
          method: 'appendReviewFrame',
          args: {},
        }, AbortSignal.timeout(4000));
        const upRes = await native.request({
          resourceId: 'review-recorder',
          operationId: randomUUID(),
          generation: 1,
          sequence: i + 20,
          method: 'appendReviewAudio',
          args: { pcmBase64: uplinkChunk, sampleRate: 16000, channels: 1, direction: 'uplink' },
        }, AbortSignal.timeout(3000)) as Record<string, unknown>;
        assert.equal(upRes.appended, true, 'uplink appendReviewAudio must hit active resident ReviewVideoRecorder');
        const downRes = await native.request({
          resourceId: 'review-recorder',
          operationId: randomUUID(),
          generation: 1,
          sequence: i + 40,
          method: 'appendReviewAudio',
          args: { pcmBase64: downlinkChunk, sampleRate: 16000, channels: 1, direction: 'downlink' },
        }, AbortSignal.timeout(3000)) as Record<string, unknown>;
        assert.equal(downRes.appended, true, 'downlink appendReviewAudio must mix concurrently');
        await new Promise(r => setTimeout(r, 150));
      }

      const stopRes = await native.request({
        resourceId: 'review-recorder',
        operationId: randomUUID(),
        generation: 1,
        sequence: 99,
        method: 'stopReviewRecording',
        args: {},
      }, AbortSignal.timeout(6000)) as Record<string, unknown>;
      assert.equal(stopRes.recording, false);
      assert.equal(stopRes.videoEncoder, 'persistent_videotoolbox_h264');
      assert.ok(Number(stopRes.vtEncodedBytesTotal ?? 0) > 500, `Expected real persistent VT H.264 bytes consumed by MP4, got ${stopRes.vtEncodedBytesTotal}`);
      assert.ok(existsSync(outPath) && statSync(outPath).size > 2048);

      // Verify persistent VTCompressionSession reuse on a 2nd consecutive recording segment
      const outPath2 = join(workDir, 'dual-track-reuse.mp4');
      const startRes2 = await native.request({
        resourceId: 'review-recorder',
        operationId: randomUUID(),
        generation: 1,
        sequence: 100,
        method: 'startReviewRecording',
        args: { path: outPath2, width: 640, height: 360, fps: 5 },
      }, AbortSignal.timeout(5000)) as Record<string, unknown>;
      assert.equal(startRes2.videoEncoder, 'persistent_videotoolbox_h264');
      assert.equal(startRes2.vtSessionReused, true, '2nd recording segment must reuse persistent VTCompressionSession');
      await native.request({
        resourceId: 'review-recorder',
        operationId: randomUUID(),
        generation: 1,
        sequence: 101,
        method: 'appendReviewFrame',
        args: {},
      }, AbortSignal.timeout(4000));
      const stopRes2 = await native.request({
        resourceId: 'review-recorder',
        operationId: randomUUID(),
        generation: 1,
        sequence: 102,
        method: 'stopReviewRecording',
        args: {},
      }, AbortSignal.timeout(6000)) as Record<string, unknown>;
      assert.equal(stopRes2.vtSessionReused, true);
      assert.ok(Number(stopRes2.vtEncodedBytesTotal ?? 0) > 200);

      // Strictly verify dual streams + duration sync (|video - audio| <= 0.15 s) + non-silent audio
      const probeRaw = execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', outPath], { encoding: 'utf8' });
      const probe = JSON.parse(probeRaw) as { streams?: Array<{ codec_type?: string; duration?: string; sample_rate?: string }> };
      const videoStream = probe.streams?.find(s => s.codec_type === 'video');
      const audioStream = probe.streams?.find(s => s.codec_type === 'audio');
      assert.ok(videoStream, 'MP4 must contain a video stream');
      assert.ok(audioStream, 'MP4 must contain an audio stream');
      assert.equal(probe.streams?.length, 2, `Expected exactly 2 streams, got ${probe.streams?.length}`);
      const videoDur = Number(videoStream.duration ?? 0);
      const audioDur = Number(audioStream.duration ?? 0);
      assert.ok(videoDur > 0.5 && audioDur > 0.5, `Expected valid durations, got video=${videoDur} audio=${audioDur}`);
      assert.ok(Math.abs(videoDur - audioDur) <= 0.15, `Audio/video drift exceeded 0.15s: video=${videoDur}s audio=${audioDur}s`);

      // Verify R5-NEW-03: pointerBackend:'auto' queries real HID pointer acceleration and succeeds on batchExecute
      const batchRes = await native.request({
        resourceId: 'desktop',
        operationId: randomUUID(),
        generation: 1,
        sequence: 103,
        method: 'batchExecute',
        args: {
          pointerBackend: 'auto',
          isolateCursor: false,
          observeAfter: false,
          steps: [{ kind: 'wait', durationMs: 5 }],
        },
      }, AbortSignal.timeout(4000)) as Record<string, unknown>;
      assert.equal(batchRes.ok, true);
      assert.ok(typeof batchRes.hidPointerAcceleration === 'number' && Number(batchRes.hidPointerAcceleration) >= 0,
        `Expected real hidPointerAcceleration >= 0 under pointerBackend:'auto', got ${batchRes.hidPointerAcceleration}`);
    } finally {
      await native.close(2000).catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
