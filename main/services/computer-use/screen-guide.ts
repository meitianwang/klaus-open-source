import { randomUUID } from 'node:crypto';
import { number, object, string, type AppSnapshot, type Bounds, type Row } from './types';

export type ScreenGuideShape = 'circle' | 'rect' | 'arrow' | 'label';
export type ScreenGuideColor = 'accent' | 'warning' | 'success' | 'danger';
export type ScreenGuideMode = 'replace' | 'append';
export type ScreenGuideSource = 'app' | 'desktop';
export type ScreenGuideCoordinateSpace = 'logical' | 'physical';

export const SCREEN_GUIDE_DEFAULT_TTL_MS = 8_000;
export const SCREEN_GUIDE_MIN_TTL_MS = 1_000;
export const SCREEN_GUIDE_MAX_TTL_MS = 30_000;
export const SCREEN_GUIDE_MAX_PER_SESSION = 12;
export const SCREEN_GUIDE_MAX_GLOBAL = 24;
export const SCREEN_GUIDE_MAX_LABEL_LENGTH = 80;
export const SCREEN_GUIDE_MAX_ID_LENGTH = 64;
export const SCREEN_GUIDE_STEP_MIN = 1;
export const SCREEN_GUIDE_STEP_MAX = 99;
export const SCREEN_GUIDE_FADE_MS = 300;
const DEFAULT_CIRCLE_DIAMETER = 48;
const CLAMP_MARGIN_DIP = 8;

const SHAPES = new Set<ScreenGuideShape>(['circle', 'rect', 'arrow', 'label']);
const COLORS = new Set<ScreenGuideColor>(['accent', 'warning', 'success', 'danger']);
const MODES = new Set<ScreenGuideMode>(['replace', 'append']);
const SOURCES = new Set<ScreenGuideSource>(['app', 'desktop']);

export interface ScreenGuideDisplay {
  id: number;
  bounds: Bounds;
  scaleFactor?: number;
}

export interface ScreenGuideDesktopCache {
  screenshot: { width: number; height: number; bounds?: Bounds };
  virtualBounds: Bounds;
  source: { width: number; height: number };
}

export type ScreenGuideAnchor =
  | { kind: 'app'; snapshot: AppSnapshot; coordinateSpace: ScreenGuideCoordinateSpace }
  | { kind: 'desktop'; desktop: ScreenGuideDesktopCache; coordinateSpace: 'physical' };

export interface ScreenGuideAnnotation {
  id: string;
  sessionId: string;
  shape: ScreenGuideShape;
  x: number;
  y: number;
  width?: number;
  height?: number;
  toX?: number;
  toY?: number;
  label?: string;
  step?: number;
  color: ScreenGuideColor;
  createdAtMs: number;
  expiresAtMs: number;
  clipped: boolean;
}

export interface ScreenGuideShowResult {
  ids: string[];
  count: number;
  expiresAtMs: number;
  clipped: boolean;
  text: string;
}

export interface ScreenGuideClearResult {
  clearedCount: number;
  remainingCount: number;
  text: string;
}

export interface ScreenGuideServiceDependencies {
  displays(): readonly ScreenGuideDisplay[];
  convertPoint?(point: { x: number; y: number }, space: ScreenGuideCoordinateSpace): { x: number; y: number };
  now?(): number;
  onChange?(annotations: readonly ScreenGuideAnnotation[], nowMs: number): void;
}

/** Map a validated screenshot point onto the source window coordinate space. */
export function mapAppScreenshotPoint(snapshot: AppSnapshot, x: number, y: number): { x: number; y: number } {
  const image = snapshot.screenshot.bounds ?? snapshot.bounds;
  return {
    x: image.x + (x / snapshot.screenshot.width) * image.width,
    y: image.y + (y / snapshot.screenshot.height) * image.height,
  };
}

/** Map a validated screenshot point onto the virtual desktop coordinate space. */
export function mapDesktopScreenshotPoint(desktop: ScreenGuideDesktopCache, x: number, y: number): { x: number; y: number } {
  const image = desktop.screenshot.bounds ?? desktop.virtualBounds;
  const spanWidth = desktop.screenshot.bounds ? image.width : desktop.source.width;
  const spanHeight = desktop.screenshot.bounds ? image.height : desktop.source.height;
  return {
    x: image.x + (x / desktop.screenshot.width) * spanWidth,
    y: image.y + (y / desktop.screenshot.height) * spanHeight,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  return Math.max(min, Math.min(max, value));
}

function pointDistanceSquaredToRect(x: number, y: number, rect: Bounds): number {
  const cx = clamp(x, rect.x, rect.x + rect.width);
  const cy = clamp(y, rect.y, rect.y + rect.height);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy;
}

function rectIntersects(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function pointInside(x: number, y: number, rect: Bounds): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function nearestDisplay(displays: readonly ScreenGuideDisplay[], x: number, y: number): ScreenGuideDisplay | undefined {
  let best: ScreenGuideDisplay | undefined;
  let bestDist = Infinity;
  for (const display of displays) {
    const dist = pointDistanceSquaredToRect(x, y, display.bounds);
    if (dist < bestDist) {
      bestDist = dist;
      best = display;
    }
  }
  return best;
}

/** Bounding box in DIP space used for display partitioning and clipping checks. */
export function annotationVisualBounds(annotation: Pick<ScreenGuideAnnotation, 'shape' | 'x' | 'y' | 'width' | 'height' | 'toX' | 'toY' | 'label' | 'step'>): Bounds {
  const labelPaddingX = annotation.label ? Math.min(340, annotation.label.length * 10 + 48) : (annotation.step !== undefined ? 36 : 0);
  const labelPaddingY = annotation.label || annotation.step !== undefined ? 44 : 0;
  if (annotation.shape === 'rect') {
    const w = Math.max(1, annotation.width ?? 1);
    const h = Math.max(1, annotation.height ?? 1);
    return {
      x: annotation.x - 16,
      y: annotation.y - labelPaddingY - 16,
      width: Math.max(w, labelPaddingX) + 32,
      height: h + labelPaddingY + 32,
    };
  }
  if (annotation.shape === 'circle') {
    const rx = Math.max(12, (annotation.width ?? DEFAULT_CIRCLE_DIAMETER) / 2);
    const ry = Math.max(12, (annotation.height ?? DEFAULT_CIRCLE_DIAMETER) / 2);
    return {
      x: annotation.x - rx - 16,
      y: annotation.y - ry - labelPaddingY - 16,
      width: Math.max(rx * 2, labelPaddingX) + 32,
      height: ry * 2 + labelPaddingY + 32,
    };
  }
  if (annotation.shape === 'arrow') {
    const toX = annotation.toX ?? annotation.x;
    const toY = annotation.toY ?? annotation.y;
    const minX = Math.min(annotation.x, toX);
    const minY = Math.min(annotation.y, toY);
    const maxX = Math.max(annotation.x, toX);
    const maxY = Math.max(annotation.y, toY);
    return {
      x: minX - 24,
      y: minY - labelPaddingY - 24,
      width: Math.max(maxX - minX, labelPaddingX) + 48,
      height: (maxY - minY) + labelPaddingY + 48,
    };
  }
  return {
    x: annotation.x - 16,
    y: annotation.y - 24,
    width: Math.max(64, labelPaddingX) + 32,
    height: Math.max(40, labelPaddingY) + 32,
  };
}

/** Clamp a mapped annotation safely into the active display topology. */
export function clampAnnotationToDisplays(
  annotation: ScreenGuideAnnotation,
  displays: readonly ScreenGuideDisplay[],
): ScreenGuideAnnotation {
  if (!displays.length) return { ...annotation, clipped: true };
  let clipped = annotation.clipped;
  let { x, y, width, height, toX, toY } = annotation;

  const clampPoint = (px: number, py: number): { x: number; y: number } => {
    if (displays.some(display => pointInside(px, py, display.bounds))) return { x: px, y: py };
    const target = nearestDisplay(displays, px, py)!;
    const marginX = Math.min(CLAMP_MARGIN_DIP, target.bounds.width / 4);
    const marginY = Math.min(CLAMP_MARGIN_DIP, target.bounds.height / 4);
    clipped = true;
    return {
      x: clamp(px, target.bounds.x + marginX, target.bounds.x + target.bounds.width - marginX),
      y: clamp(py, target.bounds.y + marginY, target.bounds.y + target.bounds.height - marginY),
    };
  };

  if (annotation.shape === 'rect') {
    const w = Math.max(1, width ?? 1);
    const h = Math.max(1, height ?? 1);
    const rect: Bounds = { x, y, width: w, height: h };
    const intersectsAny = displays.some(display => rectIntersects(rect, display.bounds));
    if (!intersectsAny) {
      const target = nearestDisplay(displays, x + w / 2, y + h / 2)!;
      const maxW = Math.max(1, target.bounds.width - CLAMP_MARGIN_DIP * 2);
      const maxH = Math.max(1, target.bounds.height - CLAMP_MARGIN_DIP * 2);
      const clampedW = Math.min(w, maxW);
      const clampedH = Math.min(h, maxH);
      x = clamp(x, target.bounds.x + CLAMP_MARGIN_DIP, target.bounds.x + target.bounds.width - clampedW - CLAMP_MARGIN_DIP);
      y = clamp(y, target.bounds.y + CLAMP_MARGIN_DIP, target.bounds.y + target.bounds.height - clampedH - CLAMP_MARGIN_DIP);
      width = clampedW;
      height = clampedH;
      clipped = true;
    } else {
      const topLeftIn = displays.some(display => pointInside(x, y, display.bounds));
      const bottomRightIn = displays.some(display => pointInside(x + w, y + h, display.bounds));
      if (!topLeftIn || !bottomRightIn) clipped = true;
    }
  } else if (annotation.shape === 'arrow') {
    const p1 = clampPoint(x, y);
    const p2 = clampPoint(toX ?? x, toY ?? y);
    x = p1.x;
    y = p1.y;
    toX = p2.x;
    toY = p2.y;
  } else {
    const p = clampPoint(x, y);
    x = p.x;
    y = p.y;
  }

  return { ...annotation, x, y, width, height, toX, toY, clipped };
}

/** Validate raw `show_screen_guide` arguments and return normalized values. */
export function parseShowScreenGuideArgs(payload: unknown): {
  mode: ScreenGuideMode;
  source?: ScreenGuideSource;
  app?: string;
  ttlMs: number;
  annotations: Array<{
    id?: string;
    shape: ScreenGuideShape;
    x: number;
    y: number;
    width?: number;
    height?: number;
    toX?: number;
    toY?: number;
    label?: string;
    step?: number;
    color: ScreenGuideColor;
  }>;
} {
  const args = object(payload);
  const modeRaw = args.mode === undefined ? 'replace' : args.mode;
  if (typeof modeRaw !== 'string' || !MODES.has(modeRaw as ScreenGuideMode)) {
    throw new Error('Invalid screen guide mode: expected replace or append');
  }
  const mode = modeRaw as ScreenGuideMode;

  let source: ScreenGuideSource | undefined;
  if (args.source !== undefined) {
    if (typeof args.source !== 'string' || !SOURCES.has(args.source as ScreenGuideSource)) {
      throw new Error('Invalid screen guide source: expected app or desktop');
    }
    source = args.source as ScreenGuideSource;
  }

  const app = args.app === undefined ? undefined : string(args.app, 'app', 4096).trim();

  let ttlMs = SCREEN_GUIDE_DEFAULT_TTL_MS;
  if (args.ttl_ms !== undefined) {
    if (typeof args.ttl_ms !== 'number' || !Number.isFinite(args.ttl_ms)) {
      throw new Error('Invalid screen guide ttl_ms');
    }
    ttlMs = Math.round(clamp(args.ttl_ms, SCREEN_GUIDE_MIN_TTL_MS, SCREEN_GUIDE_MAX_TTL_MS));
  }

  if (!Array.isArray(args.annotations) || args.annotations.length < 1 || args.annotations.length > SCREEN_GUIDE_MAX_PER_SESSION) {
    throw new Error(`Screen guide annotations must contain between 1 and ${SCREEN_GUIDE_MAX_PER_SESSION} items`);
  }

  const annotations = args.annotations.map((raw, index) => {
    const item = object(raw, `annotation[${index}]`);
    for (const key of Object.keys(item)) {
      if (!['id', 'shape', 'x', 'y', 'width', 'height', 'to_x', 'to_y', 'label', 'step', 'color'].includes(key)) {
        throw new Error(`Unknown screen guide annotation field: ${key}`);
      }
    }
    const shapeRaw = item.shape;
    if (typeof shapeRaw !== 'string' || !SHAPES.has(shapeRaw as ScreenGuideShape)) {
      throw new Error(`Invalid screen guide shape at index ${index}`);
    }
    const shape = shapeRaw as ScreenGuideShape;
    const x = number(item.x, `annotation[${index}].x`, 0, 4096);
    const y = number(item.y, `annotation[${index}].y`, 0, 4096);
    const width = item.width === undefined ? undefined : number(item.width, `annotation[${index}].width`, 1, 4096);
    const height = item.height === undefined ? undefined : number(item.height, `annotation[${index}].height`, 1, 4096);
    const toX = item.to_x === undefined ? undefined : number(item.to_x, `annotation[${index}].to_x`, 0, 4096);
    const toY = item.to_y === undefined ? undefined : number(item.to_y, `annotation[${index}].to_y`, 0, 4096);
    const id = item.id === undefined ? undefined : string(item.id, `annotation[${index}].id`, SCREEN_GUIDE_MAX_ID_LENGTH).trim();
    const label = item.label === undefined ? undefined : string(item.label, `annotation[${index}].label`, SCREEN_GUIDE_MAX_LABEL_LENGTH, true).trim() || undefined;
    const step = item.step === undefined ? undefined : number(item.step, `annotation[${index}].step`, SCREEN_GUIDE_STEP_MIN, SCREEN_GUIDE_STEP_MAX, true);
    const colorRaw = item.color === undefined ? 'accent' : item.color;
    if (typeof colorRaw !== 'string' || !COLORS.has(colorRaw as ScreenGuideColor)) {
      throw new Error(`Invalid screen guide color at index ${index}`);
    }
    const color = colorRaw as ScreenGuideColor;

    if (shape === 'rect' && (width === undefined || height === undefined)) {
      throw new Error(`Screen guide rect at index ${index} requires width and height`);
    }
    if (shape === 'arrow' && (toX === undefined || toY === undefined)) {
      throw new Error(`Screen guide arrow at index ${index} requires to_x and to_y`);
    }
    if (shape === 'label' && !label && step === undefined) {
      throw new Error(`Screen guide label at index ${index} requires label or step`);
    }
    return { id, shape, x, y, width, height, toX, toY, label, step, color };
  });

  return { mode, source, app, ttlMs, annotations };
}

export function parseClearScreenGuideArgs(payload: unknown): { id?: string; all: boolean } {
  const args = object(payload);
  const id = args.id === undefined ? undefined : string(args.id, 'id', SCREEN_GUIDE_MAX_ID_LENGTH).trim();
  if (args.all !== undefined && typeof args.all !== 'boolean') {
    throw new Error('Invalid screen guide all flag');
  }
  const all = args.all ?? (id === undefined);
  return { id, all };
}

/**
 * In-memory lifecycle manager for read-only click-through screen guide annotations.
 * Annotations never drive OS input, auto-expire via TTL, and clear immediately on
 * turn completion, Escape stop, display topology changes, or session release.
 */
export class ScreenGuideService {
  private readonly annotations: ScreenGuideAnnotation[] = [];
  private timer?: NodeJS.Timeout;
  private destroyed = false;

  constructor(private readonly deps: ScreenGuideServiceDependencies) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private convert(point: { x: number; y: number }, space: ScreenGuideCoordinateSpace): { x: number; y: number } {
    return this.deps.convertPoint ? this.deps.convertPoint(point, space) : point;
  }

  show(sessionId: string, payload: Row, anchor: ScreenGuideAnchor): ScreenGuideShowResult {
    if (this.destroyed) throw new Error('Screen guide service is closed');
    string(sessionId, 'sessionId');
    const parsed = parseShowScreenGuideArgs(payload);
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);

    const screenshot = anchor.kind === 'app' ? anchor.snapshot.screenshot : anchor.desktop.screenshot;
    const mapPoint = (px: number, py: number) => {
      if (px > screenshot.width || py > screenshot.height) {
        throw new Error(`Screen guide coordinate (${px}, ${py}) exceeds screenshot size ${screenshot.width}x${screenshot.height}`);
      }
      const mapped = anchor.kind === 'app'
        ? mapAppScreenshotPoint(anchor.snapshot, px, py)
        : mapDesktopScreenshotPoint(anchor.desktop, px, py);
      return this.convert(mapped, anchor.coordinateSpace);
    };

    const mapExtent = (px: number, py: number, pw: number, ph: number): { width: number; height: number } => {
      const origin = anchor.kind === 'app'
        ? mapAppScreenshotPoint(anchor.snapshot, px, py)
        : mapDesktopScreenshotPoint(anchor.desktop, px, py);
      const end = anchor.kind === 'app'
        ? mapAppScreenshotPoint(anchor.snapshot, px + pw, py + ph)
        : mapDesktopScreenshotPoint(anchor.desktop, px + pw, py + ph);
      const dipOrigin = this.convert(origin, anchor.coordinateSpace);
      const dipEnd = this.convert(end, anchor.coordinateSpace);
      return {
        width: Math.max(1, Math.abs(dipEnd.x - dipOrigin.x)),
        height: Math.max(1, Math.abs(dipEnd.y - dipOrigin.y)),
      };
    };

    const displays = this.deps.displays();
    const expiresAtMs = nowMs + parsed.ttlMs;

    if (parsed.mode === 'replace') {
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        if (this.annotations[i]!.sessionId === sessionId) this.annotations.splice(i, 1);
      }
    }

    const createdIds: string[] = [];
    let anyClipped = false;

    for (const item of parsed.annotations) {
      const id = item.id || `guide-${randomUUID().slice(0, 8)}`;
      const origin = mapPoint(item.x, item.y);
      let width: number | undefined;
      let height: number | undefined;
      let toX: number | undefined;
      let toY: number | undefined;

      if (item.shape === 'rect') {
        const size = mapExtent(item.x, item.y, item.width!, item.height!);
        width = size.width;
        height = size.height;
      } else if (item.shape === 'circle') {
        if (item.width !== undefined || item.height !== undefined) {
          const pw = item.width ?? item.height!;
          const ph = item.height ?? item.width!;
          const size = mapExtent(item.x, item.y, pw, ph);
          width = Math.max(16, size.width);
          height = Math.max(16, size.height);
        } else {
          width = DEFAULT_CIRCLE_DIAMETER;
          height = DEFAULT_CIRCLE_DIAMETER;
        }
      } else if (item.shape === 'arrow') {
        const dest = mapPoint(item.toX!, item.toY!);
        toX = dest.x;
        toY = dest.y;
      }

      const mapped: ScreenGuideAnnotation = clampAnnotationToDisplays({
        id,
        sessionId,
        shape: item.shape,
        x: origin.x,
        y: origin.y,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(toX !== undefined ? { toX } : {}),
        ...(toY !== undefined ? { toY } : {}),
        ...(item.label !== undefined ? { label: item.label } : {}),
        ...(item.step !== undefined ? { step: item.step } : {}),
        color: item.color,
        createdAtMs: nowMs,
        expiresAtMs,
        clipped: false,
      }, displays);

      if (mapped.clipped) anyClipped = true;

      // Replace an existing annotation with the same id in this session.
      const existingIndex = this.annotations.findIndex(entry => entry.sessionId === sessionId && entry.id === id);
      if (existingIndex >= 0) this.annotations.splice(existingIndex, 1);
      this.annotations.push(mapped);
      createdIds.push(id);
    }

    // Enforce per-session cap by keeping the newest annotations.
    const sessionEntries = this.annotations.filter(entry => entry.sessionId === sessionId);
    if (sessionEntries.length > SCREEN_GUIDE_MAX_PER_SESSION) {
      const overflow = sessionEntries.length - SCREEN_GUIDE_MAX_PER_SESSION;
      const toRemove = new Set(sessionEntries.slice(0, overflow));
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        if (toRemove.has(this.annotations[i]!)) this.annotations.splice(i, 1);
      }
    }

    // Enforce global cap across sessions.
    if (this.annotations.length > SCREEN_GUIDE_MAX_GLOBAL) {
      this.annotations.splice(0, this.annotations.length - SCREEN_GUIDE_MAX_GLOBAL);
    }

    this.scheduleNext(nowMs);
    this.notify(nowMs);

    const activeIds = this.annotations.filter(entry => entry.sessionId === sessionId).map(entry => entry.id);
    const clipNote = anyClipped ? ' Some coordinates were clamped to the visible display bounds.' : '';
    const text = `Displayed ${activeIds.length} screen guide annotation(s) (ids: ${activeIds.join(', ')}, expires_at: ${new Date(expiresAtMs).toISOString()}).${clipNote} No mouse or keyboard input was sent.`;
    return {
      ids: createdIds.filter(id => activeIds.includes(id)),
      count: activeIds.length,
      expiresAtMs,
      clipped: anyClipped,
      text,
    };
  }

  clear(sessionId: string, payload: Row): ScreenGuideClearResult {
    if (this.destroyed) throw new Error('Screen guide service is closed');
    string(sessionId, 'sessionId');
    const parsed = parseClearScreenGuideArgs(payload);
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);

    let clearedCount = 0;
    if (parsed.id !== undefined) {
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        const entry = this.annotations[i]!;
        if (entry.sessionId === sessionId && entry.id === parsed.id) {
          this.annotations.splice(i, 1);
          clearedCount++;
        }
      }
    } else if (parsed.all) {
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        if (this.annotations[i]!.sessionId === sessionId) {
          this.annotations.splice(i, 1);
          clearedCount++;
        }
      }
    }

    const remainingCount = this.annotations.filter(entry => entry.sessionId === sessionId).length;
    this.scheduleNext(nowMs);
    this.notify(nowMs);

    const text = parsed.id !== undefined
      ? (clearedCount > 0
        ? `Cleared screen guide annotation ${parsed.id}. ${remainingCount} annotation(s) remain.`
        : `No active screen guide annotation matched id ${parsed.id}. ${remainingCount} annotation(s) remain.`)
      : `Cleared ${clearedCount} screen guide annotation(s).`;
    return { clearedCount, remainingCount, text };
  }

  clearSession(sessionId: string): number {
    if (this.destroyed) return 0;
    const nowMs = this.now();
    let removed = 0;
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      if (this.annotations[i]!.sessionId === sessionId) {
        this.annotations.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) {
      this.scheduleNext(nowMs);
      this.notify(nowMs);
    }
    return removed;
  }

  clearAll(): number {
    if (this.destroyed) return 0;
    const nowMs = this.now();
    const removed = this.annotations.length;
    if (removed > 0) {
      this.annotations.length = 0;
      this.scheduleNext(nowMs);
      this.notify(nowMs);
    }
    return removed;
  }

  list(sessionId?: string): ScreenGuideAnnotation[] {
    if (this.destroyed) return [];
    const nowMs = this.now();
    this.pruneExpired(nowMs, true);
    const items = sessionId === undefined
      ? this.annotations
      : this.annotations.filter(entry => entry.sessionId === sessionId);
    return items.map(entry => ({ ...entry }));
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.annotations.length > 0) {
      this.annotations.length = 0;
      this.deps.onChange?.([], this.now());
    }
  }

  private pruneExpired(nowMs: number, notifyIfChanged: boolean): void {
    let removed = 0;
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      if (this.annotations[i]!.expiresAtMs <= nowMs) {
        this.annotations.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) {
      this.scheduleNext(nowMs);
      if (notifyIfChanged) this.notify(nowMs);
    }
  }

  private scheduleNext(nowMs: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.destroyed || this.annotations.length === 0) return;
    let earliest = Infinity;
    for (const entry of this.annotations) {
      if (entry.expiresAtMs < earliest) earliest = entry.expiresAtMs;
    }
    const delay = Math.max(0, earliest - nowMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.destroyed) return;
      this.pruneExpired(this.now(), true);
    }, delay);
    this.timer.unref?.();
  }

  private notify(nowMs: number): void {
    this.deps.onChange?.(this.annotations.map(entry => ({ ...entry })), nowMs);
  }
}
