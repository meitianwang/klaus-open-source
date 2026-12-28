import { randomUUID } from 'node:crypto';
import { number, object, string, type AppSnapshot, type Bounds, type Row } from './types';

export type ScreenGuideShape = 'circle' | 'rect' | 'arrow' | 'label' | 'line' | 'polyline' | 'arc' | 'platter' | 'ink';
export type ScreenGuideInkTool =
  | 'pen'
  | 'pen2'
  | 'pen3'
  | 'pen4'
  | 'pen5'
  | 'pen6'
  | 'pen7'
  | 'eraser'
  | 'selection'
  | 'bg'
  | 'text1';
export type ScreenGuideTypographyStyle =
  | 'largeTitle'
  | 'title'
  | 'title2'
  | 'title3'
  | 'headline'
  | 'subheadline'
  | 'body'
  | 'callout'
  | 'footnote'
  | 'caption'
  | 'caption2';
export type ScreenGuideSemanticColor = 'accent' | 'warning' | 'success' | 'danger';
export type ScreenGuideColor = ScreenGuideSemanticColor | `#${string}`;
export type ScreenGuideMode = 'replace' | 'append';
export type ScreenGuideSource = 'app' | 'desktop';
export type ScreenGuideCoordinateSpace = 'logical' | 'physical';

export const SCREEN_GUIDE_INK_TOOLS: readonly ScreenGuideInkTool[] = [
  'pen', 'pen2', 'pen3', 'pen4', 'pen5', 'pen6', 'pen7', 'eraser', 'selection', 'bg', 'text1',
];
export const SCREEN_GUIDE_TYPOGRAPHY_STYLES: readonly ScreenGuideTypographyStyle[] = [
  'largeTitle', 'title', 'title2', 'title3', 'headline', 'subheadline', 'body', 'callout', 'footnote', 'caption', 'caption2',
];
export const SCREEN_GUIDE_USER_CLEARED_NOTICE =
  'User cleared desktop shapes, labels and ink. Tools reset. Start with absolute coordinates.';

export const SCREEN_GUIDE_DEFAULT_TTL_MS = 8_000;
export const SCREEN_GUIDE_MIN_TTL_MS = 1_000;
export const SCREEN_GUIDE_MAX_TTL_MS = 30_000;
export const SCREEN_GUIDE_MAX_PER_SESSION = 12;
export const SCREEN_GUIDE_MAX_GLOBAL = 24;
export const SCREEN_GUIDE_MAX_LABEL_LENGTH = 80;
export const SCREEN_GUIDE_MAX_ID_LENGTH = 64;
export const SCREEN_GUIDE_MAX_POLYLINE_POINTS = 64;
export const SCREEN_GUIDE_STEP_MIN = 1;
export const SCREEN_GUIDE_STEP_MAX = 99;
export const SCREEN_GUIDE_FADE_MS = 300;
const DEFAULT_CIRCLE_DIAMETER = 48;
const DEFAULT_ARC_RADIUS = 36;
const DEFAULT_PLATTER_RADIUS = 14;
const CLAMP_MARGIN_DIP = 8;

const SHAPES = new Set<ScreenGuideShape>(['circle', 'rect', 'arrow', 'label', 'line', 'polyline', 'arc', 'platter', 'ink']);
const INK_TOOLS = new Set<ScreenGuideInkTool>(SCREEN_GUIDE_INK_TOOLS);
const TYPOGRAPHY_STYLES = new Set<ScreenGuideTypographyStyle>(SCREEN_GUIDE_TYPOGRAPHY_STYLES);
const SEMANTIC_COLORS = new Set<ScreenGuideSemanticColor>(['accent', 'warning', 'success', 'danger']);
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const MODES = new Set<ScreenGuideMode>(['replace', 'append']);
const SOURCES = new Set<ScreenGuideSource>(['app', 'desktop']);

export interface ScreenGuidePoint {
  x: number;
  y: number;
}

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
  | { kind: 'desktop'; desktop: ScreenGuideDesktopCache; coordinateSpace: ScreenGuideCoordinateSpace };

export interface ScreenGuideWindowAnchor {
  windowId?: number;
  bundleId?: string;
  pid?: number;
  appName?: string;
  bounds?: Bounds;
}

export interface ScreenGuideDisplayRelative {
  x: number;
  y: number;
  width?: number;
  height?: number;
  toX?: number;
  toY?: number;
  points?: ScreenGuidePoint[];
}

export interface ScreenGuideAnnotation {
  id: string;
  groupId?: string;
  sessionId: string;
  shape: ScreenGuideShape;
  x: number;
  y: number;
  width?: number;
  height?: number;
  toX?: number;
  toY?: number;
  points?: ScreenGuidePoint[];
  startAngle?: number;
  endAngle?: number;
  radius?: number;
  tint?: ScreenGuideColor;
  label?: string;
  step?: number;
  color: ScreenGuideColor;
  inkTool?: ScreenGuideInkTool;
  strokeWidthPx?: number;
  strokeSpeed?: number;
  typography?: ScreenGuideTypographyStyle;
  paddingPx?: number;
  draggable?: boolean;
  userOffset?: ScreenGuidePoint;
  preserveOnInterrupt?: boolean;
  canvasId?: string;
  createdAtMs: number;
  expiresAtMs: number;
  persistent?: boolean;
  clipped: boolean;
  displayId?: number;
  displayBounds?: Bounds;
  displayRelative?: ScreenGuideDisplayRelative;
  anchorWindow?: ScreenGuideWindowAnchor;
  obscured?: boolean;
}

export interface ScreenGuideDismissalEvent {
  sessionId: string;
  groupId: string;
  ids: string[];
  dismissedAtMs: number;
}

export interface ScreenGuideShowResult {
  ids: string[];
  groupId?: string;
  count: number;
  expiresAtMs: number | null;
  persistent?: boolean;
  clipped: boolean;
  text: string;
}

export interface ScreenGuideClearResult {
  clearedCount: number;
  remainingCount: number;
  text: string;
}

export interface ScreenGuideForegroundWindow {
  windowId?: number;
  bundleId?: string;
  pid?: number;
  bounds?: Bounds;
  /** Coordinate space of `bounds` (`'physical'` for Win32 GetWindowRect; `'logical'` for macOS). */
  coordinateSpace?: ScreenGuideCoordinateSpace;
  /** Optional list of window IDs explicitly known to be occluded by another window. */
  obscuredWindowIds?: readonly number[];
}

/**
 * Normalize a foreground window rectangle into logical DIP coordinates so
 * occlusion intersection checks stay accurate on high-DPI / mixed-DPI Windows
 * displays where Win32 `GetWindowRect` returns physical pixels.
 */
export function normalizeForegroundBoundsToLogical(
  bounds: Bounds,
  displays: readonly ScreenGuideDisplay[],
  coordinateSpace: ScreenGuideCoordinateSpace = 'logical',
): Bounds {
  if (coordinateSpace !== 'physical' || displays.length === 0) {
    return { ...bounds };
  }
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  let matched = displays[0]!;
  let bestDist = Infinity;
  for (const display of displays) {
    const sf = typeof display.scaleFactor === 'number' && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0
      ? display.scaleFactor
      : 1;
    const px = display.bounds.x * sf;
    const py = display.bounds.y * sf;
    const pw = display.bounds.width * sf;
    const ph = display.bounds.height * sf;
    if (cx >= px && cx <= px + pw && cy >= py && cy <= py + ph) {
      matched = display;
      bestDist = 0;
      break;
    }
    const dx = cx < px ? px - cx : cx > px + pw ? cx - (px + pw) : 0;
    const dy = cy < py ? py - cy : cy > py + ph ? cy - (py + ph) : 0;
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist) {
      bestDist = dist;
      matched = display;
    }
  }
  const sf = typeof matched.scaleFactor === 'number' && Number.isFinite(matched.scaleFactor) && matched.scaleFactor > 0
    ? matched.scaleFactor
    : 1;
  return {
    x: bounds.x / sf,
    y: bounds.y / sf,
    width: bounds.width / sf,
    height: bounds.height / sf,
  };
}

export interface ScreenGuideServiceDependencies {
  displays(): readonly ScreenGuideDisplay[];
  convertPoint?(point: { x: number; y: number }, space: ScreenGuideCoordinateSpace): { x: number; y: number };
  now?(): number;
  onChange?(annotations: readonly ScreenGuideAnnotation[], nowMs: number): void;
  onDismissed?(event: ScreenGuideDismissalEvent): void;
}

export function isValidScreenGuideColor(value: unknown): value is ScreenGuideColor {
  if (typeof value !== 'string') return false;
  return SEMANTIC_COLORS.has(value as ScreenGuideSemanticColor) || HEX_COLOR_PATTERN.test(value);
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

function sameBounds(a?: Bounds, b?: Bounds): boolean {
  if (!a || !b) return false;
  return Math.abs(a.x - b.x) < 0.5
    && Math.abs(a.y - b.y) < 0.5
    && Math.abs(a.width - b.width) < 0.5
    && Math.abs(a.height - b.height) < 0.5;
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

function computeDisplayRelative(annotation: ScreenGuideAnnotation, display: ScreenGuideDisplay): ScreenGuideDisplayRelative {
  const b = display.bounds;
  const w = Math.max(1, b.width);
  const h = Math.max(1, b.height);
  return {
    x: (annotation.x - b.x) / w,
    y: (annotation.y - b.y) / h,
    ...(annotation.width !== undefined ? { width: annotation.width / w } : {}),
    ...(annotation.height !== undefined ? { height: annotation.height / h } : {}),
    ...(annotation.toX !== undefined ? { toX: (annotation.toX - b.x) / w } : {}),
    ...(annotation.toY !== undefined ? { toY: (annotation.toY - b.y) / h } : {}),
    ...(annotation.points ? { points: annotation.points.map(pt => ({ x: (pt.x - b.x) / w, y: (pt.y - b.y) / h })) } : {}),
  };
}

/** Bounding box in DIP space used for display partitioning, group badges, and clipping checks. */
export function annotationVisualBounds(
  annotation: Pick<ScreenGuideAnnotation, 'shape' | 'x' | 'y' | 'width' | 'height' | 'toX' | 'toY' | 'points' | 'radius' | 'label' | 'step'>,
): Bounds {
  const labelPaddingX = annotation.label ? Math.min(340, annotation.label.length * 10 + 48) : (annotation.step !== undefined ? 36 : 0);
  const labelPaddingY = annotation.label || annotation.step !== undefined ? 44 : 0;
  if (annotation.shape === 'rect' || annotation.shape === 'platter') {
    const w = Math.max(1, annotation.width ?? 1);
    const h = Math.max(1, annotation.height ?? 1);
    return {
      x: annotation.x - 16,
      y: annotation.y - labelPaddingY - 16,
      width: Math.max(w, labelPaddingX) + 32,
      height: h + labelPaddingY + 32,
    };
  }
  if (annotation.shape === 'circle' || annotation.shape === 'arc') {
    const defaultSize = annotation.shape === 'arc' ? (annotation.radius ?? DEFAULT_ARC_RADIUS) * 2 : DEFAULT_CIRCLE_DIAMETER;
    const rx = Math.max(12, (annotation.width ?? defaultSize) / 2);
    const ry = Math.max(12, (annotation.height ?? defaultSize) / 2);
    return {
      x: annotation.x - rx - 16,
      y: annotation.y - ry - labelPaddingY - 16,
      width: Math.max(rx * 2, labelPaddingX) + 32,
      height: ry * 2 + labelPaddingY + 32,
    };
  }
  if (annotation.shape === 'arrow' || annotation.shape === 'line') {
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
  if (annotation.shape === 'polyline' && annotation.points && annotation.points.length > 0) {
    let minX = annotation.x;
    let minY = annotation.y;
    let maxX = annotation.x;
    let maxY = annotation.y;
    for (const pt of annotation.points) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
    return {
      x: minX - 20,
      y: minY - labelPaddingY - 20,
      width: Math.max(maxX - minX, labelPaddingX) + 40,
      height: (maxY - minY) + labelPaddingY + 40,
    };
  }
  return {
    x: annotation.x - 16,
    y: annotation.y - 24,
    width: Math.max(64, labelPaddingX) + 32,
    height: Math.max(40, labelPaddingY) + 32,
  };
}

/** Clamp a mapped annotation safely into the active display topology and record its anchor display. */
export function clampAnnotationToDisplays(
  annotation: ScreenGuideAnnotation,
  displays: readonly ScreenGuideDisplay[],
): ScreenGuideAnnotation {
  if (!displays.length) return { ...annotation, clipped: true };
  let clipped = annotation.clipped;
  let { x, y, width, height, toX, toY, points } = annotation;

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

  if (annotation.shape === 'rect' || annotation.shape === 'platter') {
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
  } else if (annotation.shape === 'arrow' || annotation.shape === 'line') {
    const p1 = clampPoint(x, y);
    const p2 = clampPoint(toX ?? x, toY ?? y);
    x = p1.x;
    y = p1.y;
    toX = p2.x;
    toY = p2.y;
  } else if ((annotation.shape === 'polyline' || annotation.shape === 'ink') && points && points.length > 0) {
    const clampedPoints = points.map(pt => clampPoint(pt.x, pt.y));
    points = clampedPoints;
    x = clampedPoints[0]!.x;
    y = clampedPoints[0]!.y;
  } else {
    const p = clampPoint(x, y);
    x = p.x;
    y = p.y;
  }

  const center = annotation.shape === 'rect' || annotation.shape === 'platter'
    ? { x: x + (width ?? 0) / 2, y: y + (height ?? 0) / 2 }
    : { x, y };
  const ownerDisplay = nearestDisplay(displays, center.x, center.y);
  const updated: ScreenGuideAnnotation = {
    ...annotation,
    x,
    y,
    width,
    height,
    toX,
    toY,
    ...(points ? { points } : {}),
    clipped,
    ...(ownerDisplay ? { displayId: ownerDisplay.id, displayBounds: { ...ownerDisplay.bounds } } : {}),
  };
  if (ownerDisplay) {
    updated.displayRelative = computeDisplayRelative(updated, ownerDisplay);
  }
  return updated;
}

/** Validate raw `show_screen_guide` arguments and return normalized values. */
export function parseShowScreenGuideArgs(payload: unknown): {
  mode: ScreenGuideMode;
  source?: ScreenGuideSource;
  app?: string;
  ttlMs: number;
  persistent: boolean;
  groupId?: string;
  annotations: Array<{
    id?: string;
    groupId?: string;
    shape: ScreenGuideShape;
    x: number;
    y: number;
    width?: number;
    height?: number;
    toX?: number;
    toY?: number;
    points?: ScreenGuidePoint[];
    startAngle?: number;
    endAngle?: number;
    radius?: number;
    tint?: ScreenGuideColor;
    label?: string;
    step?: number;
    color: ScreenGuideColor;
    inkTool?: ScreenGuideInkTool;
    strokeWidthPx?: number;
    strokeSpeed?: number;
    typography?: ScreenGuideTypographyStyle;
    paddingPx?: number;
    draggable?: boolean;
    preserveOnInterrupt?: boolean;
    canvasId?: string;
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
  const groupId = args.group_id === undefined ? undefined : string(args.group_id, 'group_id', SCREEN_GUIDE_MAX_ID_LENGTH).trim();

  if (args.persist !== undefined && typeof args.persist !== 'boolean') {
    throw new Error('Invalid screen guide persist flag');
  }
  let persistent = args.persist === true;
  let ttlMs = SCREEN_GUIDE_DEFAULT_TTL_MS;
  if (args.ttl_ms !== undefined) {
    if (typeof args.ttl_ms !== 'number' || !Number.isFinite(args.ttl_ms)) {
      throw new Error('Invalid screen guide ttl_ms');
    }
    if (args.ttl_ms === 0) {
      persistent = true;
      ttlMs = 0;
    } else {
      ttlMs = Math.round(clamp(args.ttl_ms, SCREEN_GUIDE_MIN_TTL_MS, SCREEN_GUIDE_MAX_TTL_MS));
    }
  } else if (persistent) {
    ttlMs = 0;
  }

  if (!Array.isArray(args.annotations) || args.annotations.length < 1 || args.annotations.length > SCREEN_GUIDE_MAX_PER_SESSION) {
    throw new Error(`Screen guide annotations must contain between 1 and ${SCREEN_GUIDE_MAX_PER_SESSION} items`);
  }

  const allowedKeys = new Set([
    'id', 'group_id', 'shape', 'x', 'y', 'width', 'height', 'to_x', 'to_y',
    'points', 'start_angle', 'end_angle', 'radius', 'tint', 'label', 'step', 'color',
    'ink_tool', 'stroke_width', 'stroke_speed', 'typography', 'padding_px',
    'draggable', 'preserve_on_interrupt', 'canvas_id',
  ]);

  const annotations = args.annotations.map((raw, index) => {
    const item = object(raw, `annotation[${index}]`);
    for (const key of Object.keys(item)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`Unknown screen guide annotation field: ${key}`);
      }
    }
    const shapeRaw = item.shape;
    if (typeof shapeRaw !== 'string' || !SHAPES.has(shapeRaw as ScreenGuideShape)) {
      throw new Error(`Invalid screen guide shape at index ${index}`);
    }
    const shape = shapeRaw as ScreenGuideShape;
    let points: ScreenGuidePoint[] | undefined;
    if (item.points !== undefined) {
      if (!Array.isArray(item.points) || item.points.length < 2 || item.points.length > SCREEN_GUIDE_MAX_POLYLINE_POINTS) {
        throw new Error(`Screen guide polyline at index ${index} requires between 2 and ${SCREEN_GUIDE_MAX_POLYLINE_POINTS} points`);
      }
      points = item.points.map((ptRaw, ptIdx) => {
        const pt = object(ptRaw, `annotation[${index}].points[${ptIdx}]`);
        return {
          x: number(pt.x, `annotation[${index}].points[${ptIdx}].x`, 0, 4096),
          y: number(pt.y, `annotation[${index}].points[${ptIdx}].y`, 0, 4096),
        };
      });
    }

    const x = item.x === undefined && (shape === 'polyline' || shape === 'ink') && points
      ? points[0]!.x
      : number(item.x, `annotation[${index}].x`, 0, 4096);
    const y = item.y === undefined && (shape === 'polyline' || shape === 'ink') && points
      ? points[0]!.y
      : number(item.y, `annotation[${index}].y`, 0, 4096);
    const width = item.width === undefined ? undefined : number(item.width, `annotation[${index}].width`, 1, 4096);
    const height = item.height === undefined ? undefined : number(item.height, `annotation[${index}].height`, 1, 4096);
    const toX = item.to_x === undefined ? undefined : number(item.to_x, `annotation[${index}].to_x`, 0, 4096);
    const toY = item.to_y === undefined ? undefined : number(item.to_y, `annotation[${index}].to_y`, 0, 4096);
    const startAngle = item.start_angle === undefined ? undefined : number(item.start_angle, `annotation[${index}].start_angle`, -360, 720);
    const endAngle = item.end_angle === undefined ? undefined : number(item.end_angle, `annotation[${index}].end_angle`, -360, 720);
    const radius = item.radius === undefined ? undefined : number(item.radius, `annotation[${index}].radius`, 0, 2048);
    if (shape === 'arc' && radius !== undefined && radius < 1) {
      throw new Error(`Screen guide arc at index ${index} requires radius >= 1`);
    }
    const id = item.id === undefined ? undefined : string(item.id, `annotation[${index}].id`, SCREEN_GUIDE_MAX_ID_LENGTH).trim();
    const itemGroupId = item.group_id === undefined ? undefined : string(item.group_id, `annotation[${index}].group_id`, SCREEN_GUIDE_MAX_ID_LENGTH).trim();
    const label = item.label === undefined ? undefined : string(item.label, `annotation[${index}].label`, SCREEN_GUIDE_MAX_LABEL_LENGTH, true).trim() || undefined;
    const step = item.step === undefined ? undefined : number(item.step, `annotation[${index}].step`, SCREEN_GUIDE_STEP_MIN, SCREEN_GUIDE_STEP_MAX, true);
    const colorRaw = item.color === undefined ? 'accent' : item.color;
    if (!isValidScreenGuideColor(colorRaw)) {
      throw new Error(`Invalid screen guide color at index ${index}`);
    }
    const color = colorRaw;
    let tint: ScreenGuideColor | undefined;
    if (item.tint !== undefined) {
      if (!isValidScreenGuideColor(item.tint)) {
        throw new Error(`Invalid screen guide tint at index ${index}`);
      }
      tint = item.tint;
    }

    let inkTool: ScreenGuideInkTool | undefined;
    if (item.ink_tool !== undefined) {
      if (typeof item.ink_tool !== 'string' || !INK_TOOLS.has(item.ink_tool as ScreenGuideInkTool)) {
        throw new Error(`Invalid screen guide ink_tool at index ${index}`);
      }
      inkTool = item.ink_tool as ScreenGuideInkTool;
    } else if (shape === 'ink') {
      inkTool = 'pen';
    }
    const strokeWidthPx = item.stroke_width === undefined ? undefined : number(item.stroke_width, `annotation[${index}].stroke_width`, 1, 64);
    const strokeSpeed = item.stroke_speed === undefined ? undefined : number(item.stroke_speed, `annotation[${index}].stroke_speed`, 0.25, 4);
    let typography: ScreenGuideTypographyStyle | undefined;
    if (item.typography !== undefined) {
      if (typeof item.typography !== 'string' || !TYPOGRAPHY_STYLES.has(item.typography as ScreenGuideTypographyStyle)) {
        throw new Error(`Invalid screen guide typography at index ${index}`);
      }
      typography = item.typography as ScreenGuideTypographyStyle;
    }
    const paddingPx = item.padding_px === undefined ? undefined : number(item.padding_px, `annotation[${index}].padding_px`, 0, 48);
    if (item.draggable !== undefined && typeof item.draggable !== 'boolean') {
      throw new Error(`Invalid screen guide draggable flag at index ${index}`);
    }
    const draggable = item.draggable;
    if (item.preserve_on_interrupt !== undefined && typeof item.preserve_on_interrupt !== 'boolean') {
      throw new Error(`Invalid screen guide preserve_on_interrupt flag at index ${index}`);
    }
    const preserveOnInterrupt = item.preserve_on_interrupt;
    const canvasId = item.canvas_id === undefined ? undefined : string(item.canvas_id, `annotation[${index}].canvas_id`, SCREEN_GUIDE_MAX_ID_LENGTH).trim() || undefined;

    if ((shape === 'rect' || shape === 'platter') && (width === undefined || height === undefined)) {
      throw new Error(`Screen guide ${shape} at index ${index} requires width and height`);
    }
    if ((shape === 'arrow' || shape === 'line') && (toX === undefined || toY === undefined)) {
      throw new Error(`Screen guide ${shape} at index ${index} requires to_x and to_y`);
    }
    if (shape === 'polyline' && (!points || points.length < 2)) {
      throw new Error(`Screen guide polyline at index ${index} requires at least 2 points`);
    }
    if (shape === 'ink' && inkTool !== 'bg' && inkTool !== 'text1' && (!points || points.length < 2) && (width === undefined || height === undefined)) {
      throw new Error(`Screen guide ink at index ${index} requires at least 2 points or width and height`);
    }
    if (shape === 'label' && !label && step === undefined) {
      throw new Error(`Screen guide label at index ${index} requires label or step`);
    }
    return {
      id, groupId: itemGroupId, shape, x, y, width, height, toX, toY, points, startAngle, endAngle, radius, tint, label, step, color,
      inkTool, strokeWidthPx, strokeSpeed, typography, paddingPx, draggable, preserveOnInterrupt, canvasId,
    };
  });

  return { mode, source, app, ttlMs, persistent, groupId, annotations };
}

export function parseClearScreenGuideArgs(payload: unknown): { id?: string; groupId?: string; all: boolean } {
  const args = object(payload);
  const id = args.id === undefined ? undefined : string(args.id, 'id', SCREEN_GUIDE_MAX_ID_LENGTH).trim();
  const groupId = args.group_id === undefined ? undefined : string(args.group_id, 'group_id', SCREEN_GUIDE_MAX_ID_LENGTH).trim();
  if (args.all !== undefined && typeof args.all !== 'boolean') {
    throw new Error('Invalid screen guide all flag');
  }
  const all = args.all ?? (id === undefined && groupId === undefined);
  return groupId !== undefined ? { id, groupId, all } : { id, all };
}

/**
 * In-memory lifecycle manager for read-only click-through screen guide annotations.
 * Supports rich primitives, persistent per-display retention, window-occlusion
 * hiding, per-group user dismissal notifications, and automatic display re-anchoring.
 */
export class ScreenGuideService {
  private readonly annotations: ScreenGuideAnnotation[] = [];
  private readonly pendingDismissals = new Map<string, ScreenGuideDismissalEvent[]>();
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
    const persistent = parsed.persistent;
    const expiresAtMs = persistent ? Number.POSITIVE_INFINITY : nowMs + parsed.ttlMs;
    const batchGroupId = parsed.groupId || `group-${randomUUID().slice(0, 8)}`;
    const anchorWindow: ScreenGuideWindowAnchor | undefined = anchor.kind === 'app'
      ? {
          windowId: anchor.snapshot.windowId,
          bundleId: anchor.snapshot.app.bundleId,
          pid: anchor.snapshot.app.pid,
          appName: anchor.snapshot.app.name,
          bounds: { ...anchor.snapshot.bounds },
        }
      : undefined;

    if (parsed.mode === 'replace') {
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        if (this.annotations[i]!.sessionId === sessionId) this.annotations.splice(i, 1);
      }
    }

    const createdIds: string[] = [];
    let anyClipped = false;

    for (const item of parsed.annotations) {
      const id = item.id || `guide-${randomUUID().slice(0, 8)}`;
      const itemGroupId = item.groupId || batchGroupId;
      const origin = mapPoint(item.x, item.y);
      let width: number | undefined;
      let height: number | undefined;
      let toX: number | undefined;
      let toY: number | undefined;
      let points: ScreenGuidePoint[] | undefined;
      let radius = item.radius;

      if (item.shape === 'rect' || item.shape === 'platter') {
        const size = mapExtent(item.x, item.y, item.width!, item.height!);
        width = size.width;
        height = size.height;
        if (item.shape === 'platter' && radius === undefined) radius = DEFAULT_PLATTER_RADIUS;
      } else if (item.shape === 'circle' || item.shape === 'arc') {
        if (item.width !== undefined || item.height !== undefined) {
          const pw = item.width ?? item.height!;
          const ph = item.height ?? item.width!;
          const size = mapExtent(item.x, item.y, pw, ph);
          width = Math.max(16, size.width);
          height = Math.max(16, size.height);
        } else if (item.shape === 'arc') {
          const d = Math.max(16, (radius ?? DEFAULT_ARC_RADIUS) * 2);
          width = d;
          height = d;
        } else {
          width = DEFAULT_CIRCLE_DIAMETER;
          height = DEFAULT_CIRCLE_DIAMETER;
        }
      } else if (item.shape === 'arrow' || item.shape === 'line') {
        const dest = mapPoint(item.toX!, item.toY!);
        toX = dest.x;
        toY = dest.y;
      } else if ((item.shape === 'polyline' || item.shape === 'ink') && item.points) {
        points = item.points.map(pt => mapPoint(pt.x, pt.y));
        if (item.shape === 'ink' && item.width !== undefined && item.height !== undefined) {
          const size = mapExtent(item.x, item.y, item.width, item.height);
          width = size.width;
          height = size.height;
        }
      } else if (item.shape === 'ink' && item.width !== undefined && item.height !== undefined) {
        const size = mapExtent(item.x, item.y, item.width, item.height);
        width = size.width;
        height = size.height;
      }

      const mapped: ScreenGuideAnnotation = clampAnnotationToDisplays({
        id,
        groupId: itemGroupId,
        sessionId,
        shape: item.shape,
        x: origin.x,
        y: origin.y,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(toX !== undefined ? { toX } : {}),
        ...(toY !== undefined ? { toY } : {}),
        ...(points ? { points } : {}),
        ...(item.shape === 'arc' ? { startAngle: item.startAngle ?? 0, endAngle: item.endAngle ?? 270 } : {}),
        ...(radius !== undefined ? { radius } : {}),
        ...(item.tint !== undefined ? { tint: item.tint } : {}),
        ...(item.label !== undefined ? { label: item.label } : {}),
        ...(item.step !== undefined ? { step: item.step } : {}),
        color: item.color,
        ...(item.inkTool !== undefined ? { inkTool: item.inkTool } : {}),
        ...(item.strokeWidthPx !== undefined ? { strokeWidthPx: item.strokeWidthPx } : {}),
        ...(item.strokeSpeed !== undefined ? { strokeSpeed: item.strokeSpeed } : {}),
        ...(item.typography !== undefined ? { typography: item.typography } : {}),
        ...(item.paddingPx !== undefined ? { paddingPx: item.paddingPx } : {}),
        ...(item.draggable !== undefined ? { draggable: item.draggable } : {}),
        ...(item.preserveOnInterrupt !== undefined ? { preserveOnInterrupt: item.preserveOnInterrupt } : {}),
        ...(item.canvasId !== undefined ? { canvasId: item.canvasId } : {}),
        createdAtMs: nowMs,
        expiresAtMs,
        persistent,
        clipped: false,
        ...(anchorWindow ? { anchorWindow } : {}),
        obscured: false,
      }, displays);

      if (mapped.clipped) anyClipped = true;

      const existingIndex = this.annotations.findIndex(entry => entry.sessionId === sessionId && entry.id === id);
      if (existingIndex >= 0) this.annotations.splice(existingIndex, 1);
      this.annotations.push(mapped);
      createdIds.push(id);
    }

    const sessionEntries = this.annotations.filter(entry => entry.sessionId === sessionId);
    if (sessionEntries.length > SCREEN_GUIDE_MAX_PER_SESSION) {
      const overflow = sessionEntries.length - SCREEN_GUIDE_MAX_PER_SESSION;
      const toRemove = new Set(sessionEntries.slice(0, overflow));
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        if (toRemove.has(this.annotations[i]!)) this.annotations.splice(i, 1);
      }
    }

    if (this.annotations.length > SCREEN_GUIDE_MAX_GLOBAL) {
      this.annotations.splice(0, this.annotations.length - SCREEN_GUIDE_MAX_GLOBAL);
    }

    this.scheduleNext(nowMs);
    this.notify(nowMs);

    const activeIds = this.annotations.filter(entry => entry.sessionId === sessionId).map(entry => entry.id);
    const clipNote = anyClipped ? ' Some coordinates were clamped to the visible display bounds.' : '';
    const lifetimeText = persistent
      ? 'persistent (retained per display until cleared or dismissed)'
      : `expires_at: ${new Date(expiresAtMs).toISOString()}`;
    const text = `Displayed ${activeIds.length} screen guide annotation(s) (group: ${batchGroupId}, ids: ${activeIds.join(', ')}, ${lifetimeText}).${clipNote} No mouse or keyboard input was sent.`;
    return {
      ids: createdIds.filter(id => activeIds.includes(id)),
      groupId: batchGroupId,
      count: activeIds.length,
      expiresAtMs: persistent ? null : expiresAtMs,
      persistent,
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
    } else if (parsed.groupId !== undefined) {
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        const entry = this.annotations[i]!;
        if (entry.sessionId === sessionId && entry.groupId === parsed.groupId) {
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
      : parsed.groupId !== undefined
        ? `Cleared ${clearedCount} screen guide annotation(s) in group ${parsed.groupId}. ${remainingCount} annotation(s) remain.`
        : `Cleared ${clearedCount} screen guide annotation(s).`;
    return { clearedCount, remainingCount, text };
  }

  /**
   * User-initiated dismissal of one annotation group from the overlay hover/click
   * close control. Queues a real-time dismissal notice for the owning session so
   * the model learns that the user closed that guide group.
   */
  dismissGroup(groupId: string): { sessionId?: string; dismissedIds: string[]; remainingCount: number } {
    if (this.destroyed || !groupId) return { dismissedIds: [], remainingCount: this.annotations.length };
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);
    const dismissedIds: string[] = [];
    let sessionId: string | undefined;
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const entry = this.annotations[i]!;
      if (entry.groupId === groupId) {
        sessionId = sessionId ?? entry.sessionId;
        dismissedIds.unshift(entry.id);
        this.annotations.splice(i, 1);
      }
    }
    if (dismissedIds.length > 0 && sessionId) {
      const event: ScreenGuideDismissalEvent = {
        sessionId,
        groupId,
        ids: dismissedIds,
        dismissedAtMs: nowMs,
      };
      const queue = this.pendingDismissals.get(sessionId) ?? [];
      queue.push(event);
      if (queue.length > 8) queue.splice(0, queue.length - 8);
      this.pendingDismissals.set(sessionId, queue);
      this.scheduleNext(nowMs);
      this.notify(nowMs);
      this.deps.onDismissed?.(event);
    }
    return { sessionId, dismissedIds, remainingCount: this.annotations.length };
  }

  /** Record a user drag offset on a draggable frosted platter and keep display anchoring current. */
  updatePlatterOffset(id: string, dx: number, dy: number): boolean {
    if (this.destroyed || !Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    const entry = this.annotations.find(item => item.id === id);
    if (!entry) return false;
    const prev = entry.userOffset ?? { x: 0, y: 0 };
    entry.userOffset = { x: prev.x + dx, y: prev.y + dy };
    entry.x += dx;
    entry.y += dy;
    const clamped = clampAnnotationToDisplays(entry, this.deps.displays());
    Object.assign(entry, clamped);
    this.notify(this.now());
    return true;
  }

  /** User-initiated clear of all annotations on a display (or all displays when omitted). */
  dismissAll(displayId?: number): { dismissedIds: string[]; remainingCount: number } {
    if (this.destroyed) return { dismissedIds: [], remainingCount: this.annotations.length };
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);
    const bySession = new Map<string, string[]>();
    const dismissedIds: string[] = [];
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const entry = this.annotations[i]!;
      if (displayId !== undefined && entry.displayId !== displayId) continue;
      dismissedIds.unshift(entry.id);
      const list = bySession.get(entry.sessionId) ?? [];
      list.unshift(entry.id);
      bySession.set(entry.sessionId, list);
      this.annotations.splice(i, 1);
    }
    for (const [sessionId, ids] of bySession.entries()) {
      const event: ScreenGuideDismissalEvent = {
        sessionId,
        groupId: 'all',
        ids,
        dismissedAtMs: nowMs,
      };
      const queue = this.pendingDismissals.get(sessionId) ?? [];
      queue.push(event);
      if (queue.length > 8) queue.splice(0, queue.length - 8);
      this.pendingDismissals.set(sessionId, queue);
      this.deps.onDismissed?.(event);
    }
    if (dismissedIds.length > 0) {
      this.scheduleNext(nowMs);
      this.notify(nowMs);
    }
    return { dismissedIds, remainingCount: this.annotations.length };
  }

  /** Consume queued user-dismissal and platter-drag offset notices for injection into the next model tool response. */
  consumeDismissalNotice(sessionId: string): string | undefined {
    const partsOut: string[] = [];
    const events = this.pendingDismissals.get(sessionId);
    if (events && events.length > 0) {
      this.pendingDismissals.delete(sessionId);
      const parts = events.map(ev => `group "${ev.groupId}" (${ev.ids.join(', ')})`);
      partsOut.push(`${SCREEN_GUIDE_USER_CLEARED_NOTICE} Dismissed ${parts.join('; ')}.`);
    }
    const movedPlatters = this.annotations.filter(
      entry => entry.sessionId === sessionId && entry.userOffset && (entry.userOffset.x !== 0 || entry.userOffset.y !== 0),
    );
    if (movedPlatters.length > 0) {
      const offsetSummary = movedPlatters
        .map(entry => `${entry.id}: previous_user_offset_points=(${Math.round(entry.userOffset!.x)}, ${Math.round(entry.userOffset!.y)})`)
        .join('; ');
      partsOut.push(`[screen_guide_platter_moved] ${offsetSummary}`);
    }
    return partsOut.length > 0 ? partsOut.join('\n') : undefined;
  }

  /**
   * Update occlusion state for window-anchored annotations when the foreground
   * window changes or another window covers the anchored target window.
   */
  updateWindowOcclusion(foreground: ScreenGuideForegroundWindow | null): boolean {
    if (this.destroyed) return false;
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);
    let changed = false;
    const obscuredSet = foreground?.obscuredWindowIds ? new Set(foreground.obscuredWindowIds) : undefined;

    const normalizedFgBounds = foreground?.bounds
      ? normalizeForegroundBoundsToLogical(
        foreground.bounds,
        this.deps.displays(),
        foreground.coordinateSpace ?? 'logical',
      )
      : undefined;

    for (const entry of this.annotations) {
      const anchor = entry.anchorWindow;
      if (!anchor) continue;
      let nextObscured = false;
      if (foreground) {
        if (anchor.windowId !== undefined && obscuredSet?.has(anchor.windowId)) {
          nextObscured = true;
        } else {
          const samePid = anchor.pid !== undefined && foreground.pid !== undefined && anchor.pid === foreground.pid;
          const sameBundle = Boolean(anchor.bundleId && foreground.bundleId && anchor.bundleId === foreground.bundleId);
          const sameWindow = anchor.windowId !== undefined && foreground.windowId !== undefined && anchor.windowId === foreground.windowId;
          const isTargetForeground = sameWindow || samePid || sameBundle;
          if (!isTargetForeground) {
            if (normalizedFgBounds) {
              nextObscured = rectIntersects(annotationVisualBounds(entry), normalizedFgBounds);
            } else {
              nextObscured = true;
            }
          }
        }
      }
      if (Boolean(entry.obscured) !== nextObscured) {
        entry.obscured = nextObscured;
        changed = true;
      }
    }
    if (changed) this.notify(nowMs);
    return changed;
  }

  /**
   * Reconcile existing annotations after display plug/unplug or resolution/layout changes.
   * Unchanged displays keep their annotations verbatim; resized/moved displays re-anchor
   * proportionally; persistent annotations on a removed display re-anchor cleanly onto
   * the surviving display without going out of bounds.
   */
  reconcileDisplays(nextDisplays: readonly ScreenGuideDisplay[]): { preserved: number; reanchored: number; removed: number } {
    if (this.destroyed) return { preserved: 0, reanchored: 0, removed: 0 };
    const nowMs = this.now();
    this.pruneExpired(nowMs, false);
    if (this.annotations.length === 0) return { preserved: 0, reanchored: 0, removed: 0 };
    if (nextDisplays.length === 0) {
      const removed = this.clearAll();
      return { preserved: 0, reanchored: 0, removed };
    }

    const byId = new Map(nextDisplays.map(d => [d.id, d]));
    let preserved = 0;
    let reanchored = 0;
    let removed = 0;
    let changed = false;

    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const entry = this.annotations[i]!;
      const matched = entry.displayId !== undefined ? byId.get(entry.displayId) : undefined;
      if (matched && sameBounds(entry.displayBounds, matched.bounds)) {
        preserved++;
        continue;
      }
      const targetDisplay = matched ?? (entry.persistent ? nextDisplays[0]! : undefined);
      if (!targetDisplay) {
        this.annotations.splice(i, 1);
        removed++;
        changed = true;
        continue;
      }

      const rel = entry.displayRelative;
      const b = targetDisplay.bounds;
      let nextAnnotation: ScreenGuideAnnotation;
      if (rel) {
        nextAnnotation = clampAnnotationToDisplays({
          ...entry,
          x: b.x + clamp(rel.x, 0.01, 0.99) * b.width,
          y: b.y + clamp(rel.y, 0.01, 0.99) * b.height,
          ...(rel.width !== undefined ? { width: Math.max(1, rel.width * b.width) } : {}),
          ...(rel.height !== undefined ? { height: Math.max(1, rel.height * b.height) } : {}),
          ...(rel.toX !== undefined ? { toX: b.x + clamp(rel.toX, 0.01, 0.99) * b.width } : {}),
          ...(rel.toY !== undefined ? { toY: b.y + clamp(rel.toY, 0.01, 0.99) * b.height } : {}),
          ...(rel.points
            ? { points: rel.points.map(pt => ({ x: b.x + clamp(pt.x, 0.01, 0.99) * b.width, y: b.y + clamp(pt.y, 0.01, 0.99) * b.height })) }
            : {}),
          clipped: false,
        }, [targetDisplay]);
      } else {
        nextAnnotation = clampAnnotationToDisplays({ ...entry, clipped: false }, [targetDisplay]);
      }
      this.annotations[i] = nextAnnotation;
      reanchored++;
      changed = true;
    }

    if (changed) {
      this.scheduleNext(nowMs);
      this.notify(nowMs);
    }
    return { preserved, reanchored, removed };
  }

  /** Returns true while any live annotation carries a window occlusion anchor. */
  hasWindowAnchoredAnnotations(): boolean {
    if (this.destroyed) return false;
    return this.annotations.some(entry => Boolean(entry.anchorWindow));
  }

  clearSession(sessionId: string, options?: { preservePersistent?: boolean; preserveInterrupt?: boolean }): number {
    if (this.destroyed) return 0;
    const nowMs = this.now();
    const preservePersistent = options?.preservePersistent === true;
    const preserveInterrupt = options?.preserveInterrupt === true;
    if (!preservePersistent && !preserveInterrupt) {
      this.pendingDismissals.delete(sessionId);
    }
    let removed = 0;
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const entry = this.annotations[i]!;
      if (entry.sessionId !== sessionId) continue;
      if (preservePersistent && entry.persistent) continue;
      if (preserveInterrupt && entry.preserveOnInterrupt) continue;
      this.annotations.splice(i, 1);
      removed++;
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
    this.pendingDismissals.clear();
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
    this.pendingDismissals.clear();
    if (this.annotations.length > 0) {
      this.annotations.length = 0;
      this.deps.onChange?.([], this.now());
    }
  }

  private pruneExpired(nowMs: number, notifyIfChanged: boolean): void {
    let removed = 0;
    for (let i = this.annotations.length - 1; i >= 0; i--) {
      const item = this.annotations[i]!;
      if (!item.persistent && Number.isFinite(item.expiresAtMs) && item.expiresAtMs <= nowMs) {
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
      if (!entry.persistent && Number.isFinite(entry.expiresAtMs) && entry.expiresAtMs < earliest) {
        earliest = entry.expiresAtMs;
      }
    }
    if (!Number.isFinite(earliest)) return;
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
