import { createHash } from 'node:crypto';
import type { Bounds } from './types';

export const FRAME_GRID_WIDTH = 32;
export const FRAME_GRID_HEIGHT = 18;
export const FRAME_GRID_LENGTH = FRAME_GRID_WIDTH * FRAME_GRID_HEIGHT;
/** Fraction of 32x18 luma cells allowed to drift (e.g. blinking caret or clock tick). */
export const FRAME_GATE_DEFAULT_DIFF_THRESHOLD = 0.015;
/** Per-cell average brightness delta (0..255) above which a block counts as changed. */
export const FRAME_GATE_BLOCK_LUMA_TOLERANCE = 12;
/** Maximum consecutive omitted screenshots before forcing a fresh full image. */
export const FRAME_GATE_MAX_CONSECUTIVE_SKIPPED = 3;

export interface FrameFingerprint {
  sha256: string;
  lumaGrid?: Uint8Array;
  width: number;
  height: number;
  bounds: Bounds;
  windowId?: number;
}

export interface FrameGateState {
  turnId: string;
  fingerprint: FrameFingerprint;
  consecutiveSkipped: number;
}

export type FrameGateReason =
  | 'first-frame'
  | 'forced'
  | 'geometry-changed'
  | 'max-skipped'
  | 'fingerprint-unavailable'
  | 'changed'
  | 'exact-match'
  | 'within-threshold';

export interface FrameGateDecision {
  skipImage: boolean;
  reason: FrameGateReason;
  diffRatio: number;
  consecutiveSkipped: number;
  nextState: FrameGateState;
}

export function parseLumaGrid(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value.length === FRAME_GRID_LENGTH ? value : undefined;
  }
  if (typeof value !== 'string' || !value || value.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return undefined;
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== FRAME_GRID_LENGTH) return undefined;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function buildFrameFingerprint(input: {
  jpegBase64: string;
  width: number;
  height: number;
  bounds: Bounds;
  windowId?: number;
  lumaGrid?: unknown;
}): FrameFingerprint {
  const sha256 = createHash('sha256').update(Buffer.from(input.jpegBase64, 'base64')).digest('hex');
  const lumaGrid = parseLumaGrid(input.lumaGrid);
  return {
    sha256,
    ...(lumaGrid ? { lumaGrid } : {}),
    width: input.width,
    height: input.height,
    bounds: { ...input.bounds },
    ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
  };
}

export function computeLumaGridDiffRatio(
  previous: Uint8Array,
  current: Uint8Array,
  cellTolerance = FRAME_GATE_BLOCK_LUMA_TOLERANCE,
): number {
  if (previous.length !== FRAME_GRID_LENGTH || current.length !== FRAME_GRID_LENGTH) return 1;
  let changed = 0;
  for (let i = 0; i < FRAME_GRID_LENGTH; i++) {
    if (Math.abs(current[i]! - previous[i]!) > cellTolerance) changed++;
  }
  return changed / FRAME_GRID_LENGTH;
}

function geometryChanged(previous: FrameFingerprint, current: FrameFingerprint): boolean {
  return previous.windowId !== current.windowId
    || previous.width !== current.width
    || previous.height !== current.height
    || previous.bounds.x !== current.bounds.x
    || previous.bounds.y !== current.bounds.y
    || previous.bounds.width !== current.bounds.width
    || previous.bounds.height !== current.bounds.height;
}

export function evaluateFrameGate(input: {
  previous?: FrameGateState;
  current: FrameFingerprint;
  turnId: string;
  forceScreenshot?: boolean;
  disableDiff?: boolean;
  diffThreshold?: number;
  cellTolerance?: number;
  maxConsecutiveSkipped?: number;
}): FrameGateDecision {
  const diffThreshold = input.diffThreshold ?? FRAME_GATE_DEFAULT_DIFF_THRESHOLD;
  const cellTolerance = input.cellTolerance ?? FRAME_GATE_BLOCK_LUMA_TOLERANCE;
  const maxSkipped = input.maxConsecutiveSkipped ?? FRAME_GATE_MAX_CONSECUTIVE_SKIPPED;
  const send = (reason: FrameGateReason, diffRatio: number): FrameGateDecision => ({
    skipImage: false,
    reason,
    diffRatio,
    consecutiveSkipped: 0,
    nextState: { turnId: input.turnId, fingerprint: input.current, consecutiveSkipped: 0 },
  });

  if (!input.previous || input.previous.turnId !== input.turnId) {
    return send('first-frame', 1);
  }
  if (input.forceScreenshot === true || input.disableDiff === true) {
    return send('forced', 1);
  }
  if (geometryChanged(input.previous.fingerprint, input.current)) {
    return send('geometry-changed', 1);
  }
  if (input.previous.consecutiveSkipped >= maxSkipped) {
    return send('max-skipped', 1);
  }
  if (input.previous.fingerprint.sha256 === input.current.sha256) {
    const consecutiveSkipped = input.previous.consecutiveSkipped + 1;
    return {
      skipImage: true,
      reason: 'exact-match',
      diffRatio: 0,
      consecutiveSkipped,
      // Retain the last-sent fingerprint as the comparison baseline so gradual
      // frame drift accumulates against what the model actually saw.
      nextState: { turnId: input.turnId, fingerprint: input.previous.fingerprint, consecutiveSkipped },
    };
  }
  if (input.previous.fingerprint.lumaGrid && input.current.lumaGrid) {
    const diffRatio = computeLumaGridDiffRatio(input.previous.fingerprint.lumaGrid, input.current.lumaGrid, cellTolerance);
    if (diffRatio < diffThreshold) {
      const consecutiveSkipped = input.previous.consecutiveSkipped + 1;
      return {
        skipImage: true,
        reason: 'within-threshold',
        diffRatio,
        consecutiveSkipped,
        nextState: { turnId: input.turnId, fingerprint: input.previous.fingerprint, consecutiveSkipped },
      };
    }
    return send('changed', diffRatio);
  }
  return send('fingerprint-unavailable', 1);
}
