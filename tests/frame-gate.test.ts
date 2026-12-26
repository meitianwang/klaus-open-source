import { strict } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from './harness';
import {
  buildFrameFingerprint,
  computeLumaGridDiffRatio,
  evaluateFrameGate,
  FRAME_GATE_BLOCK_LUMA_TOLERANCE,
  FRAME_GATE_DEFAULT_DIFF_THRESHOLD,
  FRAME_GATE_MAX_CONSECUTIVE_SKIPPED,
  FRAME_GRID_LENGTH,
  parseLumaGrid,
} from '../main/services/computer-use/frame-gate';

const h = new Harness();
const temporary = mkdtempSync(join(tmpdir(), 'klaus-frame-gate-'));

const JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
const JPEG_B = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x02, 0xff, 0xd9]).toString('base64');
const JPEG_C = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x03, 0xff, 0xd9]).toString('base64');

function makeGrid(fill: number, mutate: Array<[number, number]> = []): string {
  const bytes = new Uint8Array(FRAME_GRID_LENGTH);
  bytes.fill(fill);
  for (const [index, value] of mutate) bytes[index] = value;
  return Buffer.from(bytes).toString('base64');
}

const baseBounds = { x: 100, y: 50, width: 1280, height: 720 };

h.test('parseLumaGrid validates exact 576-byte base64 or Uint8Array grids and rejects malformed inputs', () => {
  const valid = parseLumaGrid(makeGrid(120));
  strict.equal(valid?.length, FRAME_GRID_LENGTH);
  strict.equal(valid?.[0], 120);
  strict.equal(parseLumaGrid(new Uint8Array(FRAME_GRID_LENGTH))?.length, FRAME_GRID_LENGTH);
  strict.equal(parseLumaGrid(new Uint8Array(10)), undefined);
  strict.equal(parseLumaGrid('not-base64!!!'), undefined);
  strict.equal(parseLumaGrid(Buffer.alloc(100).toString('base64')), undefined);
  strict.equal(parseLumaGrid(''), undefined);
  strict.equal(parseLumaGrid(42), undefined);
});

h.test('exact SHA-256 match skips image up to consecutive skip cap then forces refresh', () => {
  const fp = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: baseBounds, windowId: 7, lumaGrid: makeGrid(100),
  });
  const first = evaluateFrameGate({ current: fp, turnId: 'turn-1' });
  strict.equal(first.skipImage, false);
  strict.equal(first.reason, 'first-frame');
  strict.equal(first.consecutiveSkipped, 0);

  let state = first.nextState;
  for (let i = 1; i <= FRAME_GATE_MAX_CONSECUTIVE_SKIPPED; i++) {
    const decision = evaluateFrameGate({ previous: state, current: fp, turnId: 'turn-1' });
    strict.equal(decision.skipImage, true);
    strict.equal(decision.reason, 'exact-match');
    strict.equal(decision.diffRatio, 0);
    strict.equal(decision.consecutiveSkipped, i);
    state = decision.nextState;
  }

  const refresh = evaluateFrameGate({ previous: state, current: fp, turnId: 'turn-1' });
  strict.equal(refresh.skipImage, false);
  strict.equal(refresh.reason, 'max-skipped');
  strict.equal(refresh.consecutiveSkipped, 0);
});

h.test('32x18 luma grid tolerates minor cursor blink (< 1.5%) and sends on larger UI change', () => {
  const base = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: baseBounds, windowId: 7, lumaGrid: makeGrid(100),
  });
  const first = evaluateFrameGate({ current: base, turnId: 'turn-1' });

  // 6 changed blocks out of 576 = 1.04% (< 1.5%) -> skipped
  const minor = buildFrameFingerprint({
    jpegBase64: JPEG_B, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
    lumaGrid: makeGrid(100, [[0, 200], [1, 200], [2, 200], [3, 200], [4, 200], [5, 200]]),
  });
  const minorDecision = evaluateFrameGate({ previous: first.nextState, current: minor, turnId: 'turn-1' });
  strict.equal(minorDecision.skipImage, true);
  strict.equal(minorDecision.reason, 'within-threshold');
  strict.ok(minorDecision.diffRatio < FRAME_GATE_DEFAULT_DIFF_THRESHOLD);

  // Subtle brightness drift within cellTolerance (<= 12) across many blocks is tolerated
  const subtle = buildFrameFingerprint({
    jpegBase64: JPEG_C, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
    lumaGrid: makeGrid(100 + FRAME_GATE_BLOCK_LUMA_TOLERANCE),
  });
  strict.equal(computeLumaGridDiffRatio(base.lumaGrid!, subtle.lumaGrid!), 0);
  const subtleDecision = evaluateFrameGate({ previous: minorDecision.nextState, current: subtle, turnId: 'turn-1' });
  strict.equal(subtleDecision.skipImage, true);
  strict.equal(subtleDecision.reason, 'within-threshold');

  // 10 changed blocks out of 576 = 1.74% (>= 1.5%) -> sent
  const major = buildFrameFingerprint({
    jpegBase64: JPEG_C, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
    lumaGrid: makeGrid(100, Array.from({ length: 10 }, (_, idx) => [idx, 220] as [number, number])),
  });
  const majorDecision = evaluateFrameGate({ previous: subtleDecision.nextState, current: major, turnId: 'turn-1' });
  strict.equal(majorDecision.skipImage, false);
  strict.equal(majorDecision.reason, 'changed');
  strict.ok(majorDecision.diffRatio >= FRAME_GATE_DEFAULT_DIFF_THRESHOLD);
});

h.test('last-sent baseline prevents silent cumulative drift across consecutive minor frames', () => {
  const base = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: baseBounds, windowId: 7, lumaGrid: makeGrid(100),
  });
  const first = evaluateFrameGate({ current: base, turnId: 'turn-1' });

  // First drift: cells 0..5 changed (6/576 = 1.04%) -> skipped, baseline remains `base`
  const drift1 = buildFrameFingerprint({
    jpegBase64: JPEG_B, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
    lumaGrid: makeGrid(100, Array.from({ length: 6 }, (_, i) => [i, 200] as [number, number])),
  });
  const d1 = evaluateFrameGate({ previous: first.nextState, current: drift1, turnId: 'turn-1' });
  strict.equal(d1.skipImage, true);
  strict.equal(d1.nextState.fingerprint.sha256, base.sha256);

  // Second drift adds cells 6..9 (total 10/576 = 1.74% against `base`) -> must send!
  const drift2 = buildFrameFingerprint({
    jpegBase64: JPEG_C, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
    lumaGrid: makeGrid(100, Array.from({ length: 10 }, (_, i) => [i, 200] as [number, number])),
  });
  const d2 = evaluateFrameGate({ previous: d1.nextState, current: drift2, turnId: 'turn-1' });
  strict.equal(d2.skipImage, false);
  strict.equal(d2.reason, 'changed');
});

h.test('forceScreenshot, disableDiff, turn change, geometry change, and missing lumaGrid exempt frame skipping', () => {
  const base = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: baseBounds, windowId: 7, lumaGrid: makeGrid(100),
  });
  const first = evaluateFrameGate({ current: base, turnId: 'turn-1' });

  strict.equal(evaluateFrameGate({ previous: first.nextState, current: base, turnId: 'turn-2' }).reason, 'first-frame');
  strict.equal(evaluateFrameGate({ previous: first.nextState, current: base, turnId: 'turn-1', forceScreenshot: true }).reason, 'forced');
  strict.equal(evaluateFrameGate({ previous: first.nextState, current: base, turnId: 'turn-1', disableDiff: true }).reason, 'forced');

  const resized = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: { ...baseBounds, width: 1400 }, windowId: 7, lumaGrid: makeGrid(100),
  });
  strict.equal(evaluateFrameGate({ previous: first.nextState, current: resized, turnId: 'turn-1' }).reason, 'geometry-changed');

  const otherWindow = buildFrameFingerprint({
    jpegBase64: JPEG_A, width: 1280, height: 720, bounds: baseBounds, windowId: 8, lumaGrid: makeGrid(100),
  });
  strict.equal(evaluateFrameGate({ previous: first.nextState, current: otherWindow, turnId: 'turn-1' }).reason, 'geometry-changed');

  // Different JPEG bytes without lumaGrid -> fingerprint-unavailable -> always send
  const legacy = buildFrameFingerprint({
    jpegBase64: JPEG_B, width: 1280, height: 720, bounds: baseBounds, windowId: 7,
  });
  const legacyDecision = evaluateFrameGate({ previous: first.nextState, current: legacy, turnId: 'turn-1' });
  strict.equal(legacyDecision.skipImage, false);
  strict.equal(legacyDecision.reason, 'fingerprint-unavailable');
});

void h.finish(join(temporary, 'result.json'), 'frame-gate').then(code => {
  rmSync(temporary, { recursive: true, force: true });
  process.exit(code);
});
