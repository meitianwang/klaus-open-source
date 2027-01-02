import { randomUUID } from 'node:crypto';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';
import type { SentScreenEventMeta } from './screen-peer';

type Row = Record<string, unknown>;

function object(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export const SYMBOLIC_HOTKEY_NAMES = new Set<string>([
  'focus_menu_bar',
  'focus_dock',
  'focus_floating_window',
  'focus_toolbar',
  'toggle_full_keyboard_access',
  'focus_next_control',
  'toggle_zoom',
  'zoom_in',
  'zoom_out',
  'invert_screen',
  'toggle_zoom_smoothing',
  'increase_contrast',
  'decrease_contrast',
  'focus_next_window',
  'screenshot',
  'screenshot_to_clipboard',
  'screenshot_region',
  'screenshot_region_to_clipboard',
  'mission_control',
  'application_windows',
  'show_desktop',
  'focus_application_window',
  'toggle_dock_autohide',
  'focus_status_items',
  'toggle_voice_over',
  'previous_input_source',
  'next_input_source',
  'spotlight',
  'spotlight_window',
  'look_up_word',
  'space_left',
  'space_right',
  'help',
  'character_viewer',
]);

const LEGACY_SYMBOLIC_HOTKEY_ALIASES: Record<string, string> = {
  move_focus_to_menu_bar: 'focus_menu_bar',
  move_focus_to_dock: 'focus_dock',
  move_focus_to_floating_window: 'focus_floating_window',
  move_focus_to_window_toolbar: 'focus_toolbar',
  change_the_way_tab_moves_focus: 'toggle_full_keyboard_access',
  turn_keyboard_access_on_or_off: 'toggle_full_keyboard_access',
  move_focus_to_next_window: 'focus_next_window',
  move_focus_to_active_or_next_window: 'focus_application_window',
  move_focus_to_status_menus: 'focus_status_items',
  screenshot_full: 'screenshot',
  screenshot_full_clipboard: 'screenshot_to_clipboard',
  screenshot_selection: 'screenshot_region',
  screenshot_selection_clipboard: 'screenshot_region_to_clipboard',
  launchpad: 'launchpad',
  notification_center: 'notification_center',
  do_not_disturb: 'do_not_disturb',
  stage_manager: 'stage_manager',
  siri: 'siri',
  dictation: 'dictation',
  quick_note: 'quick_note',
};

function resolveSymbolicHotkeyName(raw: string): string | undefined {
  const norm = normalizeSymbolicHotkeyName(raw);
  if (SYMBOLIC_HOTKEY_NAMES.has(norm)) return norm;
  return LEGACY_SYMBOLIC_HOTKEY_ALIASES[norm];
}

function normalizeSymbolicHotkeyName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

export const HELD_MODIFIER_WIRE_NAMES = [
  'cmd',
  'right_cmd',
  'shift',
  'right_shift',
  'option',
  'right_option',
  'ctrl',
  'right_ctrl',
  'fn',
] as const;

export type HeldModifierWireName = (typeof HELD_MODIFIER_WIRE_NAMES)[number];

export function canonicalHeldModifierName(rawKey: string): HeldModifierWireName | null {
  const token = rawKey.trim().toLowerCase();
  if (!token) return null;
  let side: 'left' | 'right' | null = null;
  let base = token;
  if (base.startsWith('right_')) {
    side = 'right';
    base = base.slice(6);
  } else if (base.startsWith('left_')) {
    side = 'left';
    base = base.slice(5);
  } else if (base.endsWith('_r')) {
    side = 'right';
    base = base.slice(0, -2);
  } else if (base.endsWith('_l')) {
    side = 'left';
    base = base.slice(0, -2);
  }
  if (base === 'command' || base === 'cmd' || base === 'super' || base === 'meta' || base === 'win' || base === 'windows') {
    return side === 'right' ? 'right_cmd' : 'cmd';
  }
  if (base === 'shift') {
    return side === 'right' ? 'right_shift' : 'shift';
  }
  if (base === 'option' || base === 'alt' || base === 'opt') {
    return side === 'right' ? 'right_option' : 'option';
  }
  if (base === 'control' || base === 'ctrl') {
    return side === 'right' ? 'right_ctrl' : 'ctrl';
  }
  if (base === 'fn' || base === 'globe') {
    return 'fn';
  }
  return null;
}

export function toHelperModifierKey(mod: HeldModifierWireName): string {
  switch (mod) {
    case 'cmd':
      return 'command';
    case 'right_cmd':
      return 'right_command';
    case 'ctrl':
      return 'control';
    case 'right_ctrl':
      return 'right_control';
    case 'shift':
    case 'right_shift':
    case 'option':
    case 'right_option':
    case 'fn':
      return mod;
  }
}

function normalizeHeldKeyToken(rawKey: string): string {
  return canonicalHeldModifierName(rawKey) ?? rawKey.trim().toLowerCase();
}

function toHelperKeyToken(rawKey: string): string {
  const mod = canonicalHeldModifierName(rawKey);
  return mod ? toHelperModifierKey(mod) : rawKey.trim();
}

export function normalizeScreenCommandType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('screen.')) {
    return `computer.${trimmed.slice('screen.'.length)}`;
  }
  return trimmed;
}

function point(value: unknown): { x: number; y: number } | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const comma = trimmed.indexOf(',');
    if (comma > 0 && trimmed.indexOf(',', comma + 1) === -1) {
      const sx = trimmed.slice(0, comma).trim();
      const sy = trimmed.slice(comma + 1).trim();
      if (sx && sy) {
        const px = Number(sx);
        const py = Number(sy);
        if (Number.isFinite(px) && Number.isFinite(py)) return { x: px, y: py };
      }
    }
    return undefined;
  }
  if (Array.isArray(value) && value.length >= 2) {
    const px = finiteNumber(object(value[0])?.absolute ?? value[0]);
    const py = finiteNumber(object(value[1])?.absolute ?? value[1]);
    return px !== undefined && py !== undefined ? { x: px, y: py } : undefined;
  }
  const obj = object(value);
  if (!obj) return undefined;
  const px = finiteNumber(object(obj.x)?.absolute ?? obj.x);
  const py = finiteNumber(object(obj.y)?.absolute ?? obj.y);
  return px !== undefined && py !== undefined ? { x: px, y: py } : undefined;
}

function resolveAxis(axisVal: unknown, cursorAxis: number | undefined): { value?: number; needsCursor?: boolean } {
  const direct = finiteNumber(axisVal);
  if (direct !== undefined) return { value: direct };
  const obj = object(axisVal);
  if (!obj) return {};
  const abs = finiteNumber(obj.absolute);
  if (abs !== undefined) return { value: abs };
  const rel = finiteNumber(obj.relative);
  if (rel !== undefined) {
    if (cursorAxis === undefined) return { needsCursor: true };
    return { value: cursorAxis + rel };
  }
  return {};
}

function resolveMovePoint(command: Row, cursor?: { x: number; y: number }): { point?: { x: number; y: number }; invalid?: boolean } {
  if ('at' in command) {
    const pt = point(command.at);
    return pt ? { point: pt } : { invalid: true };
  }
  if ('absolute' in command) {
    const pt = point(command.absolute);
    return pt ? { point: pt } : { invalid: true };
  }
  if ('relative' in command) {
    if (!cursor) return { invalid: true };
    const rel = Array.isArray(command.relative)
      ? { x: finiteNumber(command.relative[0]), y: finiteNumber(command.relative[1]) }
      : { x: finiteNumber(object(command.relative)?.x), y: finiteNumber(object(command.relative)?.y) };
    if (rel.x === undefined || rel.y === undefined) return { invalid: true };
    return { point: { x: cursor.x + rel.x, y: cursor.y + rel.y } };
  }
  if ('dx' in command || 'dy' in command) {
    if (!cursor) return { invalid: true };
    const dx = finiteNumber(command.dx ?? 0);
    const dy = finiteNumber(command.dy ?? 0);
    if (dx === undefined || dy === undefined) return { invalid: true };
    return { point: { x: cursor.x + dx, y: cursor.y + dy } };
  }
  const rx = resolveAxis(command.x, cursor?.x);
  const ry = resolveAxis(command.y, cursor?.y);
  if (rx.needsCursor || ry.needsCursor || rx.value === undefined || ry.value === undefined) {
    return { invalid: true };
  }
  return { point: { x: rx.value, y: ry.value } };
}

function parseRectGeometry(command: Row): { x: number; y: number; width: number; height: number } | undefined {
  const rectField = command.rect ?? command.bounds;
  if (Array.isArray(rectField) && rectField.length >= 4) {
    const x = finiteNumber(rectField[0]);
    const y = finiteNumber(rectField[1]);
    const w = finiteNumber(rectField[2]);
    const h = finiteNumber(rectField[3]);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && w > 0 && h > 0) {
      return { x, y, width: w, height: h };
    }
  }
  const src = object(rectField) ?? command;
  const atPt = point(src.at ?? src.origin);
  const x = finiteNumber(src.x) ?? atPt?.x;
  const y = finiteNumber(src.y) ?? atPt?.y;
  const sizeArr = Array.isArray(src.size) ? src.size : undefined;
  const sizeObj = object(src.size);
  const w = finiteNumber(src.width ?? src.w ?? sizeObj?.width ?? sizeObj?.w ?? sizeObj?.x ?? sizeArr?.[0]);
  const h = finiteNumber(src.height ?? src.h ?? sizeObj?.height ?? sizeObj?.h ?? sizeObj?.y ?? sizeArr?.[1]);
  if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && w > 0 && h > 0) {
    return { x, y, width: w, height: h };
  }
  const from = point(command.from ?? command.start ?? command.p1);
  const to = point(command.to ?? command.end ?? command.p2);
  if (from && to) {
    const minX = Math.min(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const width = Math.max(4, Math.abs(to.x - from.x));
    const height = Math.max(4, Math.abs(to.y - from.y));
    return { x: minX, y: minY, width, height };
  }
  if (Array.isArray(command.points) && command.points.length >= 2) {
    const pts = command.points.map(point).filter((p): p is { x: number; y: number } => Boolean(p));
    if (pts.length >= 2) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return {
        x: minX,
        y: minY,
        width: Math.max(4, maxX - minX),
        height: Math.max(4, maxY - minY),
      };
    }
  }
  return undefined;
}

function parsePointArray(raw: unknown): Array<{ x: number; y: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ x: number; y: number }> = [];
  for (const item of raw) {
    const pt = point(item);
    if (pt) out.push(pt);
  }
  return out;
}

function discretizeArc(
  cx: number,
  cy: number,
  radius: number,
  rawStart: number,
  rawEnd: number,
  forceDegrees: boolean,
): Array<{ x: number; y: number }> {
  const isDegrees = forceDegrees || Math.abs(rawStart) > Math.PI * 2 + 0.01 || Math.abs(rawEnd) > Math.PI * 2 + 0.01;
  const startRad = isDegrees ? (rawStart * Math.PI) / 180 : rawStart;
  const endRad = isDegrees ? (rawEnd * Math.PI) / 180 : rawEnd;
  const steps = 24;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= steps; i++) {
    const t = startRad + ((endRad - startRad) * i) / steps;
    pts.push({
      x: Math.round((cx + Math.cos(t) * radius) * 100) / 100,
      y: Math.round((cy + Math.sin(t) * radius) * 100) / 100,
    });
  }
  return pts;
}

function normalizeKeyToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed === '+') return 'plus';
  if (trimmed.length > 2 && trimmed.endsWith('++')) {
    return `${trimmed.slice(0, -1)}plus`;
  }
  return trimmed;
}

function extractKeyList(raw: unknown): string[] | undefined {
  if (typeof raw === 'string' && raw.trim() && raw.length <= 100) {
    return [normalizeKeyToken(raw)];
  }
  if (Array.isArray(raw) && raw.length > 0 && raw.length <= 8) {
    const parts: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.trim() || entry.length > 48) return undefined;
      parts.push(normalizeKeyToken(entry));
    }
    return parts;
  }
  return undefined;
}

const INK_NAMED_COLORS: Record<string, string> = {
  red: '#ff3b30',
  orange: '#ff9500',
  yellow: '#ffcc00',
  green: '#34c759',
  mint: '#00c7be',
  teal: '#30b0c7',
  cyan: '#32ade6',
  sky: '#38bdf8',
  blue: '#007aff',
  indigo: '#5856d6',
  purple: '#af52de',
  violet: '#8b5cf6',
  magenta: '#ff2d55',
  pink: '#ff2d55',
  brown: '#a2845e',
  white: '#ffffff',
  black: '#000000',
  gray: '#8e8e93',
  grey: '#8e8e93',
  silver: '#c7c7cc',
  gold: '#ffd60a',
  accent: '#007aff',
};

const PEN_DEFAULT_COLORS: Record<string, string> = {
  pen: '#007aff',
  pen2: '#ff3b30',
  pen3: '#34c759',
  pen4: '#ff9500',
  pen5: '#af52de',
  pen6: '#ffcc00',
  pen7: '#ffffff',
};

const INK_TOOLS = new Set([
  'pen', 'pen2', 'pen3', 'pen4', 'pen5', 'pen6', 'pen7',
  'bg', 'eraser', 'selection', 'text1',
]);

const INK_GESTURES = new Set([
  'stroke', 'single', 'hold', 'lift', 'up', 'move', 'down', 'lower', 'on', 'off', 'copy', 'cut', 'paste',
]);

export const DEFAULT_INK_STROKE_WIDTH_PT = 2;

export const DRAWING_LABEL_TEXT_STYLES = [
  'largeTitle',
  'title1',
  'title2',
  'title3',
  'headline',
  'body',
  'callout',
  'subheadline',
  'footnote',
  'caption1',
  'caption2',
] as const;

export type DrawingLabelTextStyle = (typeof DRAWING_LABEL_TEXT_STYLES)[number];

const DRAWING_LABEL_TEXT_STYLE_ALIASES: Record<string, DrawingLabelTextStyle> = {
  largetitle: 'largeTitle',
  large_title: 'largeTitle',
  'large-title': 'largeTitle',
  title1: 'title1',
  title_1: 'title1',
  'title-1': 'title1',
  title2: 'title2',
  title_2: 'title2',
  'title-2': 'title2',
  title3: 'title3',
  title_3: 'title3',
  'title-3': 'title3',
  headline: 'headline',
  body: 'body',
  callout: 'callout',
  subheadline: 'subheadline',
  sub_headline: 'subheadline',
  'sub-headline': 'subheadline',
  footnote: 'footnote',
  caption1: 'caption1',
  caption_1: 'caption1',
  'caption-1': 'caption1',
  caption2: 'caption2',
  caption_2: 'caption2',
  'caption-2': 'caption2',
};

export function normalizeDrawingLabelTextStyle(raw: unknown): DrawingLabelTextStyle | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return key ? DRAWING_LABEL_TEXT_STYLE_ALIASES[key] : undefined;
}

function normalizeInkColor(raw: unknown): { ok: true; hex?: string; system?: boolean; clear?: boolean } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true };
  if (typeof raw !== 'string') return { ok: false };
  const clean = raw.trim().toLowerCase();
  if (!clean) return { ok: true };
  if (clean === 'system' || clean === 'default' || clean === 'auto') return { ok: true, system: true };
  if (clean === 'clear' || clean === 'transparent' || clean === 'none') return { ok: true, clear: true };
  const named = INK_NAMED_COLORS[clean];
  if (named) return { ok: true, hex: named };
  if (clean.startsWith('#')) {
    const body = clean.slice(1);
    if (/^[0-9a-f]{3}$/.test(body)) {
      return { ok: true, hex: `#${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}` };
    }
    if (/^[0-9a-f]{4}$/.test(body)) {
      return { ok: true, hex: `#${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}${body[3]}${body[3]}` };
    }
    if (/^[0-9a-f]{6}$/.test(body) || /^[0-9a-f]{8}$/.test(body)) {
      return { ok: true, hex: `#${body}` };
    }
  }
  return { ok: false };
}

function extractDrawingStyle(command: Row): {
  id?: string;
  color?: string;
  strokeColor?: string;
  fillColor?: string;
  width?: number;
  opacity?: number;
  fontSizePx?: number;
  textStyle?: DrawingLabelTextStyle;
  emphasized?: boolean;
  fontFamily?: string;
} {
  const style = object(command.style);
  const rawId = command.drawing_id ?? command.id;
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 128) : undefined;
  const rawStroke = command.strokeColor ?? command.stroke_color ?? style?.stroke ?? command.color ?? style?.color;
  const rawFill = command.fillColor ?? command.fill_color ?? style?.fill ?? command.color ?? style?.color;
  const rawPrimary = command.color ?? style?.color ?? style?.stroke ?? style?.fill ?? command.strokeColor ?? command.stroke_color ?? command.fillColor ?? command.fill_color;
  const normPrimary = normalizeInkColor(rawPrimary);
  const normStroke = normalizeInkColor(rawStroke);
  const normFill = normalizeInkColor(rawFill);
  const width = finiteNumber(command.stroke_width ?? command.strokeWidth ?? command.width_px ?? command.width ?? style?.width);
  const opacity = finiteNumber(command.opacity ?? style?.opacity);
  const textStyleCandidate = typeof command.style === 'string'
    ? command.style
    : (style?.text_style ?? style?.textStyle ?? style?.style ?? command.text_style ?? command.textStyle);
  const textStyle = normalizeDrawingLabelTextStyle(textStyleCandidate);
  const emphasizedRaw = command.emphasized ?? style?.emphasized;
  const emphasized = typeof emphasizedRaw === 'boolean' ? emphasizedRaw : undefined;
  const fontRaw = command.font ?? command.font_family ?? command.fontFamily ?? style?.font ?? style?.font_family ?? style?.fontFamily;
  const fontFamily = typeof fontRaw === 'string' && fontRaw.trim() ? fontRaw.trim().slice(0, 128) : undefined;
  const fontSizePx = finiteNumber(
    command.size ?? command.font_size ?? command.fontSize ?? style?.size ?? style?.font_size ?? style?.fontSize,
  );
  return {
    ...(id ? { id } : {}),
    ...(normPrimary.ok && normPrimary.hex ? { color: normPrimary.hex } : (typeof rawPrimary === 'string' ? { color: rawPrimary } : {})),
    ...(normStroke.ok && normStroke.hex ? { strokeColor: normStroke.hex } : (typeof rawStroke === 'string' ? { strokeColor: rawStroke } : {})),
    ...(normFill.ok && normFill.hex ? { fillColor: normFill.hex } : (typeof rawFill === 'string' ? { fillColor: rawFill } : {})),
    ...(width !== undefined ? { width } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(fontSizePx !== undefined && fontSizePx > 0 ? { fontSizePx } : {}),
    ...(textStyle ? { textStyle } : {}),
    ...(emphasized !== undefined ? { emphasized } : {}),
    ...(fontFamily ? { fontFamily } : {}),
  };
}

function resolveInkPoints(
  rawPoints: unknown,
  initialOrigin?: { x: number; y: number },
): { ok: true; points: Array<{ x: number; y: number }>; last?: { x: number; y: number } } | { ok: false; reason: string } {
  if (rawPoints === undefined || rawPoints === null) {
    return { ok: true, points: [], last: initialOrigin };
  }
  if (!Array.isArray(rawPoints)) {
    return { ok: false, reason: 'invalid_ink_points_type' };
  }
  const out: Array<{ x: number; y: number }> = [];
  let cursor = initialOrigin;
  for (const entry of rawPoints) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      const comma = trimmed.indexOf(',');
      if (comma <= 0 || trimmed.indexOf(',', comma + 1) !== -1) {
        return { ok: false, reason: 'malformed_ink_point_string' };
      }
      const sx = trimmed.slice(0, comma).trim();
      const sy = trimmed.slice(comma + 1).trim();
      if (!sx || !sy) return { ok: false, reason: 'malformed_ink_point_string' };
      const nx = Number(sx);
      const ny = Number(sy);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        return { ok: false, reason: 'non_finite_ink_point' };
      }
      const relX = sx.startsWith('+') || sx.startsWith('-');
      const relY = sy.startsWith('+') || sy.startsWith('-');
      if ((relX || relY) && !cursor) {
        return { ok: false, reason: 'relative_ink_point_without_origin' };
      }
      const resolved = {
        x: relX ? cursor!.x + nx : nx,
        y: relY ? cursor!.y + ny : ny,
      };
      out.push(resolved);
      cursor = resolved;
    } else {
      const pt = point(entry);
      if (!pt) return { ok: false, reason: 'malformed_ink_point_item' };
      out.push(pt);
      cursor = pt;
    }
  }
  return { ok: true, points: out, last: cursor };
}

interface InkToolSlotState {
  position?: { x: number; y: number };
  color?: string;
  size?: number;
  speed?: number;
  down: boolean;
  strokeId?: string;
  strokePoints: Array<{ x: number; y: number }>;
}

type InkTextBackgroundState =
  | { mode: 'system' }
  | { mode: 'off' }
  | { mode: 'color'; color: string };
export interface InputBoundary {
  eventId: string;
  afterNtpMs: number;
  requirePicture: boolean;
  pictureReady: boolean;
  submissionId: string;
  accepted: boolean;
  labelsOnly: boolean;
  onProgress(): void;
  onReady?(): void;
}

export type ScreenCommandExecuteResult = boolean | {
  ok: boolean;
  status?: 'denied' | 'cancelled' | 'failed';
  reason?: string;
};

export interface ScreenCommandTraceEntry {
  batchSeq: number;
  commandId: string;
  type: string;
  op: string;
  status: 'succeeded' | 'skipped' | 'failed' | 'cancelled' | 'preview';
  code?: string;
  reason?: string;
  durationMs?: number;
  reviewBlocked: boolean;
  heldModifiersCount: number;
  heldButtonsCount: number;
  textBytes?: number;
}

export interface CanvasSurfaceRecord {
  id: string;
  title?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible: boolean;
}

interface CommandSink {
  label(text: string, final: boolean): void;
  inkText?(text: string): void;
  execute(action: CompactDslActionDescriptor, signal: AbortSignal): Promise<ScreenCommandExecuteResult>;
  send(payload: Row): void;
  hangup(): void;
  inspect?(): Promise<void>;
  trace?(entry: ScreenCommandTraceEntry): void;
}

interface ClickHistory {
  x: number;
  y: number;
  button: string;
  count: number;
  atMs: number;
}

type CommandReceiptStatus = 'succeeded' | 'skipped' | 'failed';

const CLICK_PACING_WINDOW_MS = 450;
const CLICK_PACING_RADIUS_PX = 4;
const MAX_SENT_EVENT_RECORDS = 128;

export class ScreenCommands {
  private readonly partial = new Map<string, Row>();
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, AbortController>();
  private readonly retired = new Set<string>();
  private readonly heldKeys = new Set<string>();
  private readonly heldModifiers: HeldModifierWireName[] = [];
  private readonly heldButtons = new Set<string>();
  private readonly sentEvents = new Map<string, SentScreenEventMeta>();
  private readonly canvases = new Map<string, CanvasSurfaceRecord>();
  private readonly inkTools = new Map<string, InkToolSlotState>();
  private readonly previewInkIds = new Set<string>();
  private inkTextBackground: InkTextBackgroundState = { mode: 'system' };
  private inkSelectionPoints: Array<{ x: number; y: number }> = [];
  private inkSelectionBounds?: { minX: number; minY: number; maxX: number; maxY: number };
  private inkClipboardItems: Row[] = [];
  private readonly inkRenderedItems = new Map<string, Row>();
  private replaceNextText = true;
  private spokenSubmission?: string;
  private pendingAnnotationDismissed = false;
  private pendingAnnotationWindowChanged = false;
  private readonly previewLayers = new Set<string>();
  private cursorAngleDegrees = 0;
  private liveInkPoints: Array<{ x: number; y: number }> = [];
  private tail = Promise.resolve();
  private lastBatch = -1;
  private stopped = false;
  private hangingUp = false;
  /**
   * True only after a `computer.confirm` review is denied, cancelled, or withdrawn,
   * gating subsequent commands in that unapproved confirmation sequence until a new
   * user input/speech boundary or explicit `computer.stop` resets the gate.
   * Ordinary command failures or unknown commands NEVER lock the call.
   */
  private reviewBlocked = false;
  private preview?: string;
  private cursor?: { x: number; y: number };
  private lastClick?: ClickHistory;
  private confirmation?: AbortController;
  private boundary?: InputBoundary;

  constructor(private readonly sink: CommandSink) {}

  beginInput(boundary?: InputBoundary): void {
    this.interruptPendingForNewInput({ clearCommittedText: boundary !== undefined });
    this.spokenSubmission = undefined;
    this.boundary = boundary;
    this.cursor = undefined;
    this.lastClick = undefined;
    this.preview = undefined;
    this.liveInkPoints = [];
    this.reviewBlocked = false;
    this.partial.clear();
  }

  // 0x100af7978 -> 0x100b3d5e0 -> 0x100b288c4: retire tool state, not
  // raster layers. A paused pen cannot reuse a stale relative origin.
  private pauseInk(): void {
    this.inkTools.clear();
    this.inkSelectionPoints = [];
    this.inkSelectionBounds = undefined;
    this.liveInkPoints = [];
    for (const id of this.previewInkIds) this.cancelPreview(id);
  }

  private cancelPreview(id: string): void {
    if (!this.previewInkIds.delete(id)) return;
    this.tail = this.tail.then(async () => {
      if (this.stopped) return;
      await this.discardPreview(id);
    });
  }

  private async discardPreview(id: string): Promise<void> {
    if (!this.previewLayers.delete(id)) return;
    await this.sink.execute({ kind: 'guide', payload: { cancelPreview: id }, requiresConfirmation: false, rawLine: 'guide' },
      new AbortController().signal).catch(() => false);
  }

  private resetBoard(): void {
    // 0x100b2adac / 0x1003557e8: a board reset also retires held tool state.
    this.inkRenderedItems.clear();
    this.inkTextBackground = { mode: 'system' };
    this.inkTools.clear();
    this.inkSelectionPoints = [];
    this.inkSelectionBounds = undefined;
    this.liveInkPoints = [];
    this.previewLayers.clear();
    this.pendingAnnotationDismissed = false;
    this.pendingAnnotationWindowChanged = false;
  }

  private commitTextBoundary(): void {
    if (!this.replaceNextText) return;
    for (const [id, item] of this.inkRenderedItems) {
      if (item.shape === 'ink_platter' || item.shape === 'label') this.inkRenderedItems.delete(id);
    }
    this.replaceNextText = false;
  }

  private hasCommittedTextLayers(): boolean {
    for (const item of this.inkRenderedItems.values()) {
      if (item.shape === 'ink_platter' || item.shape === 'label') return true;
    }
    return false;
  }

  private async clearCommittedTextLayers(): Promise<void> {
    if (this.stopped || !this.hasCommittedTextLayers()) return;
    for (const [id, item] of this.inkRenderedItems) {
      if (item.shape === 'ink_platter' || item.shape === 'label') {
        this.inkRenderedItems.delete(id);
      }
    }
    await this.sink.execute(
      { kind: 'guide', payload: { replaceText: true, items: [] }, requiresConfirmation: false, rawLine: 'guide' },
      new AbortController().signal,
    ).catch(() => false);
  }

  noteAnnotationDismissed(id?: string): void {
    if (this.stopped) return;
    if (typeof id === 'string' && id.length > 0) {
      for (const rawId of id.split(',')) {
        const cleanId = rawId.trim();
        if (cleanId) this.inkRenderedItems.delete(cleanId);
      }
    }
    this.pendingAnnotationDismissed = true;
  }

  noteAnnotationWindowChanged(id?: string): void {
    if (this.stopped) return;
    if (typeof id === 'string' && id.length > 0) {
      for (const rawId of id.split(',')) {
        const cleanId = rawId.trim();
        if (cleanId) this.inkRenderedItems.delete(cleanId);
      }
    }
    this.pendingAnnotationWindowChanged = true;
  }

  private consumePendingAnnotationNoticeOutput(): Row | undefined {
    const windowChanged = this.pendingAnnotationWindowChanged;
    const dismissed = this.pendingAnnotationDismissed;
    if (!windowChanged && !dismissed) return undefined;
    this.pendingAnnotationWindowChanged = false;
    this.pendingAnnotationDismissed = false;
    if (windowChanged && dismissed) {
      return 'Annotation changed. Check a fresh picture before clicking.\nDismissed annotation.' as unknown as Row;
    }
    if (windowChanged) {
      return 'Annotation changed. Check a fresh picture before clicking.' as unknown as Row;
    }
    return '\nDismissed annotation.' as unknown as Row;
  }

  /**
   * Aborts any in-flight pending commands and releases held synthetic inputs
   * during user barge-in / steering without tearing down the live WebRTC call.
   */
  interruptPendingForNewInput(options?: { clearCommittedText?: boolean }): void {
    this.pauseInk();
    this.replaceNextText = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const id of this.partial.keys()) this.retired.add(id);
    this.partial.clear();
    this.confirmation?.abort();
    this.confirmation = undefined;
    this.reviewBlocked = false;
    if ((options?.clearCommittedText ?? true) && !this.stopped && this.hasCommittedTextLayers()) {
      this.tail = this.tail.then(async () => {
        await this.clearCommittedTextLayers();
      });
    }
    if (!this.stopped && (this.heldKeys.size > 0 || this.heldButtons.size > 0)) {
      this.clearAllHeldState();
      this.tail = this.tail.then(async () => {
        if (this.stopped) return;
        await this.sink.execute(
          { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
          new AbortController().signal,
        ).catch(() => false);
      });
    }
  }

  /**
   * Resets a prior denied-confirmation gate when the user begins a new spoken
   * utterance in an ongoing voice session without clobbering active batches.
   */
  resetReviewGateOnUserSpeech(): void {
    if (!this.confirmation) this.reviewBlocked = false;
  }

  // A submission, not a meter sample or a gap between batches, owns text.
  acceptSpokenInput(submissionId?: string, options?: { immediateClear?: boolean }): void {
    if (submissionId && submissionId === this.spokenSubmission) return;
    this.spokenSubmission = submissionId;
    const immediateClear = options?.immediateClear ?? true;
    // 0x10037356c / 0x100b29914: order the boundary with the paint queue.
    // A previous reply can still be waiting for the native commit receipt.
    this.tail = this.tail.then(async () => {
      this.replaceNextText = true;
      if (immediateClear) {
        await this.clearCommittedTextLayers();
      }
    });
    this.resetReviewGateOnUserSpeech();
  }

  isReviewBlocked(): boolean {
    return this.reviewBlocked;
  }

  heldModifierSnapshot(): string[] {
    return [...this.heldModifiers];
  }

  close(): void {
    this.stopped = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.partial.clear();
    this.retired.clear();
    this.heldKeys.clear();
    this.heldModifiers.length = 0;
    this.heldButtons.clear();
    this.canvases.clear();
    this.boundary = undefined;
  }

  // Command batches are connection-wide. Receipt of a label is not an end-of-turn
  // marker. Retire stale drafts through ready/cancelled and acknowledge them once.
  private outdated(event: Row, update: Row): boolean {
    const boundary = this.boundary;
    if (!boundary) return false;
    const submission = update.submission_id ?? event.submission_id;
    if (!boundary.accepted || !boundary.pictureReady) return true;
    if (submission != null && submission !== boundary.submissionId) return true;
    const stamp = update.input_video_capture_ntp_ms;
    // A continued draft inherits the correlation of its first accepted part.
    if (stamp == null || stamp === 0) {
      return boundary.requirePicture && submission == null && !this.partial.has(String(update.command_id));
    }
    return typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp < boundary.afterNtpMs;
  }

  private emitTrace(entry: Omit<ScreenCommandTraceEntry, 'reviewBlocked' | 'heldModifiersCount' | 'heldButtonsCount'>): void {
    this.sink.trace?.({
      ...entry,
      reviewBlocked: this.reviewBlocked,
      heldModifiersCount: this.heldModifiers.length,
      heldButtonsCount: this.heldButtons.size,
    });
  }

  lookupSentEvent(eventId: string): SentScreenEventMeta | undefined {
    return this.sentEvents.get(eventId);
  }

  private recordSentEvent(eventId: string, meta: SentScreenEventMeta): void {
    this.sentEvents.set(eventId, meta);
    if (this.sentEvents.size > MAX_SENT_EVENT_RECORDS) {
      const oldest = this.sentEvents.keys().next().value;
      if (oldest !== undefined) this.sentEvents.delete(oldest);
    }
  }

  private recordHeldKey(rawKey: string): void {
    const token = normalizeHeldKeyToken(rawKey);
    if (!token) return;
    this.heldKeys.add(token);
    const mod = canonicalHeldModifierName(rawKey);
    if (mod && !this.heldModifiers.includes(mod)) {
      this.heldModifiers.push(mod);
    }
  }

  private removeHeldKey(rawKey: string): void {
    const token = normalizeHeldKeyToken(rawKey);
    if (!token) return;
    this.heldKeys.delete(token);
    const mod = canonicalHeldModifierName(rawKey);
    if (mod) {
      const idx = this.heldModifiers.indexOf(mod);
      if (idx !== -1) this.heldModifiers.splice(idx, 1);
    }
  }

  private clearAllHeldState(): void {
    this.heldKeys.clear();
    this.heldModifiers.length = 0;
    this.heldButtons.clear();
  }

  private nextClickCount(x: number, y: number, button: string, explicitCount?: number): number {
    if (explicitCount !== undefined) {
      const clamped = Math.max(1, Math.min(3, Math.trunc(explicitCount)));
      this.lastClick = { x, y, button, count: clamped, atMs: Date.now() };
      return clamped;
    }
    const now = Date.now();
    const prev = this.lastClick;
    if (
      prev
      && prev.button === button
      && now - prev.atMs <= CLICK_PACING_WINDOW_MS
      && Math.hypot(x - prev.x, y - prev.y) <= CLICK_PACING_RADIUS_PX
    ) {
      const next = prev.count >= 3 ? 1 : prev.count + 1;
      this.lastClick = { x, y, button, count: next, atMs: now };
      return next;
    }
    this.lastClick = { x, y, button, count: 1, atMs: now };
    return 1;
  }

  handle(event: Row): void {
    if (this.stopped || this.hangingUp || event.type !== 'computer.commands' || !Array.isArray(event.updates)) return;
    if (typeof event.batch_seq !== 'number' || !Number.isSafeInteger(event.batch_seq) || event.batch_seq <= this.lastBatch) return;
    const batchSeq = event.batch_seq;
    this.lastBatch = batchSeq;
    for (const raw of event.updates) {
      const update = object(raw);
      const id = update?.command_id;
      if (!update || typeof id !== 'string' || !id || id.length > 256) continue;
      if (this.seen.size + this.retired.size >= 8192) return this.sink.hangup();
      const updateCmdType = normalizeScreenCommandType(update.command_type);
      if (update.op === 'cancelled') {
        const priorType = normalizeScreenCommandType(this.partial.get(id)?.type);
        const wasConfirm = priorType === 'computer.confirm'
          || (updateCmdType === 'computer.confirm' && !this.retired.has(id) && !this.outdated(event, update));
        if (wasConfirm) {
          this.reviewBlocked = true;
        }
        this.retired.delete(id);
        this.partial.delete(id);
        this.pending.get(id)?.abort();
        this.seen.add(id);
        if (this.preview === id) this.sink.label('', false);
        this.cancelPreview(id);
        this.emitTrace({ batchSeq, commandId: id, type: priorType ?? updateCmdType ?? 'unknown', op: 'cancelled', status: 'cancelled' });
        continue;
      }
      if (this.seen.has(id) || (update.op !== 'begin' && update.op !== 'delta' && update.op !== 'ready')) continue;
      const rawCommand = object(update.command);
      const command: Row | undefined = rawCommand
        ? { ...rawCommand, ...(normalizeScreenCommandType(rawCommand.type) ? { type: normalizeScreenCommandType(rawCommand.type) } : {}) }
        : undefined;
      const prior = this.partial.get(id);
      // 0x10037356c: an ink preview is distinct from placement metadata.
      const ink = object(update.ink_preview);
      const previewObj = ink ? { ...ink, type: 'computer.ink' } : object(update.preview);
      const kind = normalizeScreenCommandType(command?.type ?? updateCmdType ?? prior?.type ?? previewObj?.type);
      if (this.retired.has(id) || this.outdated(event, update) || (this.boundary?.labelsOnly && kind !== 'computer.label')) {
        this.partial.delete(id);
        if (update.op === 'ready') {
          this.retired.delete(id);
          this.seen.add(id);
          this.receipt(id, 'skipped', { code: 'stale_context', batchSeq, commandType: kind ?? 'unknown' });
          this.emitTrace({ batchSeq, commandId: id, type: kind ?? 'unknown', op: 'ready', status: 'skipped', code: 'stale_context' });
        } else {
          this.retired.add(id);
        }
        continue;
      }
      if (!this.partial.has(id) && this.partial.size + this.pending.size >= 128) return this.sink.hangup();
      const submission = update.submission_id ?? event.submission_id;
      if (!this.boundary && typeof submission === 'string') {
        const batchCarriesText = Array.isArray(event.updates) && event.updates.some((entry: unknown) => {
          const entryObj = object(entry);
          const cmd = object(entryObj?.command) ?? object(entryObj?.preview);
          const t = normalizeScreenCommandType(cmd?.type ?? entryObj?.command_type);
          if (t === 'computer.label') return true;
          if (t === 'computer.ink') {
            const toolRaw = typeof cmd?.tool === 'string' ? cmd.tool.trim().toLowerCase() : '';
            return toolRaw === 'text1' || toolRaw === 'text';
          }
          return false;
        });
        this.acceptSpokenInput(submission, { immediateClear: !batchCarriesText });
      }
      if (kind !== 'computer.clear' && kind !== 'computer.annotations.clear') this.boundary?.onProgress();

      if (update.op === 'begin' || update.op === 'delta') {
        const incoming = command ?? previewObj;
        const draft: Row = { ...prior, ...incoming };
        if (updateCmdType) {
          draft.type = updateCmdType;
        } else if (draft.type) {
          draft.type = normalizeScreenCommandType(draft.type);
        }
        if (Array.isArray(prior?.points) && incoming?.points === undefined) {
          draft.points = [...prior.points];
        }
        if (update.field === 'points' || Array.isArray(update.points)) {
          const deltaPts = Array.isArray(update.points)
            ? update.points
            : (Array.isArray(update.append) ? update.append : undefined);
          if (deltaPts) {
            const basePts = Array.isArray(prior?.points)
              ? prior.points
              : (Array.isArray(incoming?.points) ? incoming.points : []);
            draft.points = [...basePts, ...deltaPts];
          }
        }
        if (typeof update.append === 'string' && (!update.field || update.field === 'text')) {
          draft.text = String(draft.text ?? '') + update.append;
        }
        if (typeof draft.text === 'string' && draft.text.length > 65536) return this.sink.hangup();
        this.partial.set(id, draft);
        if (draft.type === 'computer.label' && typeof draft.text === 'string' && !('at' in draft)) {
          this.preview = id;
          this.sink.label(draft.text, false);
        } else if (draft.type === 'computer.label' && 'at' in draft && !this.boundary?.labelsOnly) {
          this.dispatchStreamingLabelPreview(id, draft);
        } else if (draft.type === 'computer.ink' && !this.boundary?.labelsOnly) {
          this.dispatchStreamingInkPreview(id, draft);
        }
        continue;
      }

      // op === 'ready'
      this.partial.delete(id);
      this.previewInkIds.delete(id);
      this.seen.add(id);
      const mergedReady: Row | undefined = command && prior
        ? {
          ...prior,
          ...command,
          ...(Array.isArray(prior.points) && command.points === undefined ? { points: prior.points } : {}),
          ...(typeof prior.text === 'string' && command.text === undefined ? { text: prior.text } : {}),
          type: normalizeScreenCommandType(command.type ?? prior.type),
        }
        : (command ?? (prior ? { ...prior, type: normalizeScreenCommandType(prior.type) } : undefined));
      const readyType = normalizeScreenCommandType(mergedReady?.type);

      if (!mergedReady || !readyType) {
        this.receipt(id, 'failed', { code: 'invalid_command', batchSeq, commandType: 'unknown' });
        this.emitTrace({ batchSeq, commandId: id, type: 'unknown', op: 'ready', status: 'failed', code: 'invalid_command', reason: 'missing_command_type' });
        continue;
      }

      // 0x10037b4bc / 0x10037b58c: retire the replayable input only
      // after the picture and receipt fences accept a ready command.
      this.boundary?.onReady?.();
      if (readyType === 'computer.clear') {
        this.preview = undefined;
        this.sink.label('', false);
        this.enqueueExecution(batchSeq, id, readyType, mergedReady);
        continue;
      }

      if (
        readyType === 'computer.confirm.cancel'
        || readyType === 'computer.cancel_confirmation'
        || readyType === 'computer.cancelConfirmation'
      ) {
        this.reviewBlocked = true;
        if (this.confirmation) {
          this.confirmation.abort();
          const nackId = randomUUID();
          this.recordSentEvent(nackId, { eventType: 'computer.input.nack', batchSeq, commandType: readyType });
          this.sink.send({ type: 'computer.input.nack', event_id: nackId, reason: 'review_cancelled' });
        }
        this.receipt(id, 'succeeded', { batchSeq, commandType: readyType });
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        continue;
      }

      if (readyType === 'computer.label' && !('at' in mergedReady)) {
        if (typeof mergedReady.text !== 'string') {
          this.receipt(id, 'failed', { code: 'invalid_command', batchSeq, commandType: readyType });
          this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'failed', code: 'invalid_command', reason: 'missing_label_text' });
          continue;
        }
        this.preview = undefined;
        this.sink.label(mergedReady.text, true);
        const labelNotice = this.consumePendingAnnotationNoticeOutput();
        this.receipt(id, 'succeeded', {
          ...(labelNotice ? { output: labelNotice } : {}),
          batchSeq,
          commandType: readyType,
        });
        this.emitTrace({
          batchSeq,
          commandId: id,
          type: readyType,
          op: 'ready',
          status: 'succeeded',
          durationMs: 0,
          textBytes: Buffer.byteLength(mergedReady.text, 'utf8'),
        });
        continue;
      }

      if (readyType === 'computer.stop') {
        this.interruptPendingForNewInput();
        this.receipt(id, 'succeeded', { batchSeq, commandType: readyType });
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        continue;
      }

      if (readyType === 'computer.hangup') {
        this.hangingUp = true;
        const hadHeldInputs = this.heldKeys.size > 0 || this.heldButtons.size > 0;
        this.clearAllHeldState();
        this.receipt(id, 'succeeded', { batchSeq, commandType: readyType });
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        this.tail = this.tail.then(async () => {
          if (this.stopped) return;
          if (hadHeldInputs) {
            await this.sink.execute(
              { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
              new AbortController().signal,
            ).catch(() => false);
          }
          if (!this.stopped) {
            this.sink.hangup();
          }
        });
        return;
      }

      this.enqueueExecution(batchSeq, id, readyType, mergedReady);
    }
  }

  private enqueueExecution(batchSeq: number, id: string, readyType: string, ready: Row): void {
    const controller = new AbortController();
    this.pending.set(id, controller);
    if (readyType === 'computer.confirm') {
      if (this.confirmation) {
        this.reviewBlocked = true;
        this.confirmation.abort();
      } else {
        // A fresh explicit confirmation prompt starts a new gated review window.
        this.reviewBlocked = false;
      }
      this.confirmation = controller;
    }

    this.tail = this.tail.then(async () => {
      const startedAt = Date.now();
      try {
        if (this.stopped) return;
        if (controller.signal.aborted) {
          if (this.confirmation === controller) {
            this.confirmation = undefined;
            this.reviewBlocked = true;
          }
          if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
            this.clearAllHeldState();
            await this.sink.execute(
              { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
              new AbortController().signal,
            ).catch(() => false);
          }
          this.receipt(id, 'skipped', { code: 'cancelled', batchSeq, commandType: readyType });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'skipped',
            code: 'cancelled',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (this.reviewBlocked) {
          if (this.confirmation === controller) this.confirmation = undefined;
          this.receipt(id, 'skipped', { code: 'cancelled', batchSeq, commandType: readyType });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'skipped',
            code: 'cancelled',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (readyType === 'computer.canvas.list') {
          const canvases = [...this.canvases.values()];
          this.receipt(id, 'succeeded', { output: { canvases }, batchSeq, commandType: readyType });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'succeeded',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (readyType === 'computer.inspect') {
          await this.sink.inspect?.().catch(() => {});
          const inspectAction: CompactDslActionDescriptor = {
            kind: 'inspect',
            payload: {},
            requiresConfirmation: false,
            rawLine: 'inspect',
          };
          await this.sink.execute(inspectAction, controller.signal).catch(() => true);
          const inspectNotice = this.consumePendingAnnotationNoticeOutput();
          this.receipt(id, 'succeeded', {
            ...(inspectNotice ? { output: inspectNotice } : {}),
            batchSeq,
            commandType: readyType,
          });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'succeeded',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        const translated = this.translateCommand(readyType, ready, id);
        if (!translated.ok) {
          if (this.confirmation === controller) this.confirmation = undefined;
          this.receipt(id, translated.status, { code: translated.code, batchSeq, commandType: readyType });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: translated.status,
            code: translated.code,
            ...(translated.reason ? { reason: translated.reason } : {}),
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        let allOk = true;
        let failureReason: string | undefined;
        let execDisposition: 'denied' | 'cancelled' | 'failed' | undefined;
        for (const action of translated.actions) {
          if (controller.signal.aborted) {
            allOk = false;
            failureReason = 'aborted';
            execDisposition = 'cancelled';
            break;
          }
          if (action.kind === 'guide' && this.previewLayers.has(id)) action.payload.finishPreview = id;
          const execRes = await this.sink.execute(action, controller.signal).catch((err: unknown) => ({
            ok: false,
            reason: err instanceof Error ? err.message.slice(0, 160) : 'execute_threw',
          }));
          const ok = typeof execRes === 'boolean' ? execRes : execRes.ok;
          if (!ok) {
            allOk = false;
            if (
              typeof execRes === 'object'
              && execRes
              && ('status' in execRes)
              && (execRes.status === 'denied' || execRes.status === 'cancelled' || execRes.status === 'failed')
            ) {
              execDisposition = execRes.status;
            }
            failureReason = typeof execRes === 'object' && execRes && typeof execRes.reason === 'string'
              ? execRes.reason.slice(0, 160)
              : 'executor_returned_false';
            break;
          }
        }

        const wasConfirm = readyType === 'computer.confirm';
        if (this.confirmation === controller) this.confirmation = undefined;

        if (!allOk || controller.signal.aborted) {
          const cancelledOrDenied = wasConfirm
            || controller.signal.aborted
            || execDisposition === 'denied'
            || execDisposition === 'cancelled';
          if (cancelledOrDenied && (this.heldKeys.size > 0 || this.heldButtons.size > 0)) {
            this.clearAllHeldState();
            await this.sink.execute(
              { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
              new AbortController().signal,
            ).catch(() => false);
          }
          if (wasConfirm || execDisposition === 'denied' || execDisposition === 'cancelled') {
            this.reviewBlocked = true;
            if (wasConfirm) this.cursor = undefined;
            if (!this.stopped) {
              this.receipt(id, 'skipped', { code: 'cancelled', batchSeq, commandType: readyType });
            }
            this.emitTrace({
              batchSeq,
              commandId: id,
              type: readyType,
              op: 'ready',
              status: 'skipped',
              code: 'cancelled',
              ...(failureReason ? { reason: failureReason } : {}),
              durationMs: Date.now() - startedAt,
            });
            return;
          }
          const status: CommandReceiptStatus = controller.signal.aborted ? 'skipped' : 'failed';
          const code = controller.signal.aborted ? 'cancelled' : 'execution_failed';
          if (!this.stopped) {
            this.receipt(id, status, { code, batchSeq, commandType: readyType });
          }
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status,
            code,
            ...(failureReason ? { reason: failureReason } : {}),
            durationMs: Date.now() - startedAt,
            ...(translated.textBytes !== undefined ? { textBytes: translated.textBytes } : {}),
          });
          return;
        }

        // Apply post-execution state transitions only after native execution succeeds.
        if (translated.actions.some(action => action.kind === 'guide')) this.previewLayers.delete(id);
        translated.onCommit?.();
        if (readyType === 'computer.label' && 'at' in ready) {
          const labelEventId = randomUUID();
          this.recordSentEvent(labelEventId, { eventType: 'computer.label.updated', batchSeq, commandType: readyType });
          this.sink.send({ type: 'computer.label.updated', event_id: labelEventId, command_id: id });
        }
        if (!this.stopped) {
          const noticeOutput = (!wasConfirm && !translated.output) ? this.consumePendingAnnotationNoticeOutput() : undefined;
          this.receipt(id, 'succeeded', {
            review: wasConfirm,
            ...(translated.output ? { output: translated.output } : (noticeOutput ? { output: noticeOutput } : {})),
            batchSeq,
            commandType: readyType,
          });
        }
        this.emitTrace({
          batchSeq,
          commandId: id,
          type: readyType,
          op: 'ready',
          status: 'succeeded',
          durationMs: Date.now() - startedAt,
          ...(translated.textBytes !== undefined ? { textBytes: translated.textBytes } : {}),
        });
      } finally {
        if (this.previewLayers.has(id) && !this.stopped) await this.discardPreview(id);
        this.pending.delete(id);
      }
    });
  }

  private getInkToolSlot(tool: string): InkToolSlotState {
    let slot = this.inkTools.get(tool);
    if (!slot) {
      slot = {
        color: PEN_DEFAULT_COLORS[tool],
        size: tool === 'bg' ? 20 : (tool === 'text1' ? undefined : DEFAULT_INK_STROKE_WIDTH_PT),
        down: false,
        strokePoints: [],
      };
      this.inkTools.set(tool, slot);
    }
    return slot;
  }

  private dispatchStreamingLabelPreview(id: string, draft: Row): void {
    const at = point(draft.at) ?? point(draft);
    const text = typeof draft.text === 'string' ? draft.text : '';
    if (!at || !text.trim()) return;
    const ds = extractDrawingStyle(draft);
    const labelId = ds.id ?? id;
    const previewItem: Row = {
      id: labelId,
      shape: 'ink_platter',
      x: at.x,
      y: at.y,
      label: text.slice(0, 4000),
      ...(ds.fontSizePx ? { fontSizePx: ds.fontSizePx } : {}),
      ...(ds.textStyle ? { textStyle: ds.textStyle } : (ds.fontSizePx ? {} : { textStyle: 'body' })),
      ...(ds.emphasized !== undefined ? { emphasized: ds.emphasized } : {}),
      ...(ds.fontFamily ? { fontFamily: ds.fontFamily } : {}),
      ...(ds.color ? { color: ds.color, textColor: ds.color } : {}),
      backgroundMode: 'system',
    };
    this.previewInkIds.add(id);
    this.tail = this.tail.then(async () => {
      if (this.stopped || !this.previewInkIds.has(id)) return;
      await this.presentPreview(id, previewItem);
    });
  }

  private dispatchStreamingInkPreview(id: string, draft: Row): void {
    const rawTool = typeof draft.tool === 'string' ? draft.tool.trim().toLowerCase() : '';
    if (!rawTool || !INK_TOOLS.has(rawTool)) return;
    const slot = this.getInkToolSlot(rawTool);
    const normColor = normalizeInkColor(draft.color);
    const color = (normColor.ok && normColor.hex) ? normColor.hex : slot.color;
    const size = finiteNumber(draft.size) ?? slot.size;

    if (rawTool === 'text1') {
      const text = typeof draft.text === 'string' ? draft.text : '';
      if (!text) return;
      const ptsRes = resolveInkPoints(draft.points, slot.position);
      const anchor = (ptsRes.ok && ptsRes.points.length > 0 ? ptsRes.points[0] : undefined)
        ?? point(draft.at ?? draft.point)
        ?? slot.position;
      if (!anchor) return;
      const bg = this.inkTextBackground;
      const previewItem: Row = {
        id,
        shape: 'ink_platter',
        x: anchor.x,
        y: anchor.y,
        label: text.slice(0, 4000),
        ...(size && size > 0 ? { fontSizePx: size } : {}),
        ...(color ? { textColor: color } : {}),
        backgroundMode: bg.mode,
        ...(bg.mode === 'color' ? { backgroundColor: bg.color } : {}),
      };
      this.previewInkIds.add(id);
      this.tail = this.tail.then(async () => {
        if (this.stopped || !this.previewInkIds.has(id)) return;
        await this.presentPreview(id, previewItem);
      });
      return;
    }

    if (rawTool.startsWith('pen') || rawTool === 'bg') {
      const gesture = typeof draft.gesture === 'string' ? draft.gesture.trim().toLowerCase() : 'stroke';
      if (gesture === 'on' || gesture === 'off' || gesture === 'move' || gesture === 'lift' || gesture === 'up') return;
      const ptsRes = resolveInkPoints(draft.points, slot.position);
      if (!ptsRes.ok || ptsRes.points.length === 0) return;
      const combined = slot.down && slot.strokePoints.length > 0
        ? [...slot.strokePoints, ...ptsRes.points]
        : ptsRes.points;
      const strokeId = slot.down && slot.strokeId ? slot.strokeId : id;
      const width = size && size > 0 ? size : (rawTool === 'bg' ? 20 : DEFAULT_INK_STROKE_WIDTH_PT);
      const opacity = rawTool === 'bg' ? 0.34 : undefined;
      const previewItem: Row = combined.length === 1
        ? {
          id: strokeId,
          shape: 'ring',
          x: combined[0]!.x,
          y: combined[0]!.y,
          radius: Math.max(3, width),
          ...(color ? { color } : {}),
          width,
          ...(opacity !== undefined ? { opacity } : {}),
        }
        : {
          id: strokeId,
          shape: 'stroke',
          points: combined,
          ...(color ? { color } : {}),
          width,
          ...(opacity !== undefined ? { opacity } : {}),
        };
      this.previewInkIds.add(id);
      this.tail = this.tail.then(async () => {
        if (this.stopped || !this.previewInkIds.has(id)) return;
        await this.presentPreview(id, previewItem);
      });
    }
  }

  private async presentPreview(id: string, item: Row): Promise<void> {
    const replaceText = item.shape === 'ink_platter' && this.replaceNextText;
    const result = await this.sink.execute({ kind: 'guide', payload: { previewId: id, items: [item], ...(replaceText ? { replaceText } : {}) },
      requiresConfirmation: false, rawLine: 'guide' }, new AbortController().signal).catch(() => false);
    if (typeof result === 'boolean' ? result : result.ok) {
      this.previewLayers.add(id);
    }
  }

  private translateInkToolCommand(
    commandId: string,
    command: Row,
    mk: (kind: CompactDslActionDescriptor['kind'], payload: Row, requiresConfirmation?: boolean) => CompactDslActionDescriptor,
  ):
    | { ok: true; actions: CompactDslActionDescriptor[]; textBytes?: number; onCommit?: () => void }
    | { ok: false; status: CommandReceiptStatus; code: string; reason: string } {
    const rawTool = typeof command.tool === 'string' ? command.tool.trim().toLowerCase() : '';
    if (!rawTool || !INK_TOOLS.has(rawTool)) {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'unknown_ink_tool' };
    }
    const rawGesture = command.gesture !== undefined && command.gesture !== null
      ? (typeof command.gesture === 'string' ? command.gesture.trim().toLowerCase() : '__invalid__')
      : 'stroke';
    if (!INK_GESTURES.has(rawGesture)) {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'unknown_ink_gesture' };
    }
    // 0x100e80944: single, hold, lift, move and lower are separate phases.
    const gesture = rawGesture === 'up' ? 'lift' : rawGesture === 'lower' ? 'down' : rawGesture;

    if (command.text !== undefined && rawTool !== 'text1') {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_text_only_on_text1' };
    }
    if (command.color !== undefined) {
      const checkColor = normalizeInkColor(command.color);
      if (!checkColor.ok) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_ink_color' };
      }
    }
    if (command.size !== undefined) {
      const sz = finiteNumber(command.size);
      if (sz === undefined || sz <= 0 || sz > 512) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_ink_size' };
      }
    }
    if (command.speed !== undefined) {
      const spd = finiteNumber(command.speed);
      if (spd === undefined || spd < 1 || spd > 10000) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_ink_speed' };
      }
    }

    const slot = this.getInkToolSlot(rawTool);
    const normColor = normalizeInkColor(command.color);
    const explicitHex = normColor.ok ? normColor.hex : undefined;
    const explicitSystem = normColor.ok && normColor.system === true;
    const explicitClear = normColor.ok && normColor.clear === true;
    const nextSize = finiteNumber(command.size);
    const nextSpeed = finiteNumber(command.speed);

    // 1. Background state & highlighter (`tool: "bg"`)
    if (rawTool === 'bg') {
      if (gesture === 'on') {
        if (Array.isArray(command.points) && command.points.length > 0) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_bg_toggle_forbids_points' };
        }
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            if (explicitClear) {
              this.inkTextBackground = { mode: 'off' };
            } else if (explicitHex && !explicitSystem) {
              this.inkTextBackground = { mode: 'color', color: explicitHex };
            } else {
              this.inkTextBackground = { mode: 'system' };
            }
          },
        };
      }
      if (gesture === 'off') {
        if (Array.isArray(command.points) && command.points.length > 0) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_bg_toggle_forbids_points' };
        }
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            this.inkTextBackground = { mode: 'off' };
          },
        };
      }
      if (gesture === 'copy' || gesture === 'cut' || gesture === 'paste') {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'unsupported_bg_gesture' };
      }
    } else if (gesture === 'on' || gesture === 'off') {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_on_off_only_for_bg' };
    }

    // 2. Floating screen text platter (`tool: "text1"`)
    if (rawTool === 'text1') {
      if (gesture === 'move') {
        const ptsRes = resolveInkPoints(command.points, slot.position);
        if (!ptsRes.ok) return { ok: false, status: 'failed', code: 'invalid_command', reason: ptsRes.reason };
        if (ptsRes.points.length !== 1) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_move_requires_single_point' };
        }
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            slot.position = ptsRes.last;
            if (explicitHex) slot.color = explicitHex;
            if (nextSize !== undefined) slot.size = nextSize;
          },
        };
      }
      if (gesture === 'lift') {
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            slot.down = false;
          },
        };
      }
      const text = typeof command.text === 'string' ? command.text : '';
      if (!text.trim()) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_ink_text' };
      }
      const ptsRes = resolveInkPoints(command.points, slot.position);
      if (!ptsRes.ok) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: ptsRes.reason };
      }
      if (ptsRes.points.length > 1) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_text1_requires_single_point' };
      }
      const anchor = ptsRes.points[0] ?? point(command.at ?? command.point) ?? slot.position;
      if (!anchor) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_ink_text1_anchor' };
      }
      const effectiveColor = explicitSystem ? undefined : (explicitHex ?? (command.color === undefined ? undefined : slot.color));
      const effectiveSize = nextSize ?? slot.size;
      const bg = this.inkTextBackground;
      const item: Row = {
        id: commandId,
        shape: 'ink_platter',
        x: anchor.x,
        y: anchor.y,
        label: text.slice(0, 4000),
        ...(effectiveSize && effectiveSize > 0 ? { fontSizePx: effectiveSize } : {}),
        ...(effectiveColor ? { textColor: effectiveColor } : {}),
        backgroundMode: bg.mode,
        ...(bg.mode === 'color' ? { backgroundColor: bg.color } : {}),
      };
      const textBytes = Buffer.byteLength(text, 'utf8');
      return {
        ok: true,
        actions: [mk('guide', { items: [item], ...(this.replaceNextText ? { replaceText: true } : {}) })],
        textBytes,
        onCommit: () => {
          this.commitTextBoundary();
          slot.position = anchor;
          if (explicitHex) slot.color = explicitHex;
          if (nextSize !== undefined) slot.size = nextSize;
          this.inkRenderedItems.set(commandId, item);
          this.sink.inkText?.(text);
        },
      };
    }

    // 3. Selection tool (`tool: "selection"`)
    if (rawTool === 'selection') {
      const ptsRes = resolveInkPoints(command.points, slot.position);
      if (!ptsRes.ok) return { ok: false, status: 'failed', code: 'invalid_command', reason: ptsRes.reason };

      if (gesture === 'move') {
        if (ptsRes.points.length !== 1) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_move_requires_single_point' };
        }
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            slot.position = ptsRes.last;
            slot.down = false;
          },
        };
      }
      if (gesture === 'lift') {
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            if (ptsRes.points.length > 0) {
              this.inkSelectionPoints.push(...ptsRes.points);
              slot.position = ptsRes.last;
            }
            slot.down = false;
            if (this.inkSelectionPoints.length > 0) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const p of this.inkSelectionPoints) {
                if (p.x < minX) minX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.x > maxX) maxX = p.x;
                if (p.y > maxY) maxY = p.y;
              }
              this.inkSelectionBounds = { minX: minX - 12, minY: minY - 12, maxX: maxX + 12, maxY: maxY + 12 };
            }
          },
        };
      }
      if (gesture === 'copy' || gesture === 'cut') {
        if (ptsRes.points.length > 0) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_selection_clipboard_forbids_points' };
        }
        const bounds = this.inkSelectionBounds;
        const selected: Row[] = [];
        if (bounds) {
          for (const item of this.inkRenderedItems.values()) {
            const pts = Array.isArray(item.points) ? (item.points as Array<{ x: number; y: number }>) : undefined;
            const hit = pts
              ? pts.some(p => p.x >= bounds.minX && p.x <= bounds.maxX && p.y >= bounds.minY && p.y <= bounds.maxY)
              : (typeof item.x === 'number' && typeof item.y === 'number'
                && item.x >= bounds.minX && item.x <= bounds.maxX
                && item.y >= bounds.minY && item.y <= bounds.maxY);
            if (hit) selected.push({ ...item });
          }
        }
        const actions = gesture === 'cut' && bounds
          ? [mk('guide', { eraseRect: bounds })]
          : [];
        return {
          ok: true,
          actions,
          onCommit: () => {
            this.inkClipboardItems = selected;
            if (gesture === 'cut' && bounds) {
              for (const s of selected) {
                if (typeof s.id === 'string') this.inkRenderedItems.delete(s.id);
              }
            }
          },
        };
      }
      if (gesture === 'paste') {
        if (ptsRes.points.length > 1) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_paste_accepts_at_most_one_point' };
        }
        const targetPt = ptsRes.points[0] ?? slot.position;
        const bounds = this.inkSelectionBounds;
        const originX = bounds ? (bounds.minX + bounds.maxX) * 0.5 : (targetPt?.x ?? 0);
        const originY = bounds ? (bounds.minY + bounds.maxY) * 0.5 : (targetPt?.y ?? 0);
        const dx = targetPt ? targetPt.x - originX : 24;
        const dy = targetPt ? targetPt.y - originY : 24;
        const pasted: Row[] = this.inkClipboardItems.map((orig, idx) => {
          const newId = `${commandId}_p${idx}`;
          if (Array.isArray(orig.points)) {
            return {
              ...orig,
              id: newId,
              points: (orig.points as Array<{ x: number; y: number }>).map(p => ({ x: p.x + dx, y: p.y + dy })),
            };
          }
          return {
            ...orig,
            id: newId,
            ...(typeof orig.x === 'number' ? { x: orig.x + dx } : {}),
            ...(typeof orig.y === 'number' ? { y: orig.y + dy } : {}),
          };
        });
        return {
          ok: true,
          actions: pasted.length > 0 ? [mk('guide', { items: pasted })] : [],
          onCommit: () => {
            if (targetPt) slot.position = targetPt;
            for (const item of pasted) {
              if (typeof item.id === 'string') this.inkRenderedItems.set(item.id, item);
            }
          },
        };
      }
      if (ptsRes.points.length === 0) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_selection_points' };
      }
      return {
        ok: true,
        actions: [],
        onCommit: () => {
          const nextPts = slot.down ? [...this.inkSelectionPoints, ...ptsRes.points] : [...ptsRes.points];
          this.inkSelectionPoints = nextPts;
          slot.position = ptsRes.last;
          slot.down = gesture === 'down' || gesture === 'hold';
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const p of nextPts) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
          this.inkSelectionBounds = { minX: minX - 12, minY: minY - 12, maxX: maxX + 12, maxY: maxY + 12 };
        },
      };
    }

    if (gesture === 'copy' || gesture === 'cut' || gesture === 'paste') {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_clipboard_only_for_selection' };
    }

    // 4. Eraser (`tool: "eraser"`)
    if (rawTool === 'eraser') {
      const ptsRes = resolveInkPoints(command.points, slot.position);
      if (!ptsRes.ok) return { ok: false, status: 'failed', code: 'invalid_command', reason: ptsRes.reason };
      if (gesture === 'move') {
        if (ptsRes.points.length !== 1) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_move_requires_single_point' };
        }
        return {
          ok: true,
          actions: [],
          onCommit: () => {
            slot.position = ptsRes.last;
            slot.down = false;
          },
        };
      }
      // 0x100b29d58: eraser motion includes the previous held endpoint.
      const path = slot.down && slot.position && ptsRes.points.length
        ? [slot.position, ...ptsRes.points] : ptsRes.points;
      if (gesture === 'lift') {
        const actions = path.length > 0
          ? [mk('guide', { erasePoints: path, eraseRadius: nextSize ?? slot.size ?? 28 })]
          : [];
        return {
          ok: true,
          actions,
          onCommit: () => {
            if (ptsRes.last) slot.position = ptsRes.last;
            slot.down = false;
          },
        };
      }
      if (command.clear === true) {
        return {
          ok: true,
          actions: [mk('guide', { clear: true })],
          onCommit: () => {
            this.resetBoard();
          },
        };
      }
      const erasePts = path.length > 0 ? path : (slot.position ? [slot.position] : []);
      if (erasePts.length === 0) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_eraser_points' };
      }
      const eraseRadius = nextSize ?? slot.size ?? 28;
      return {
        ok: true,
        actions: [mk('guide', { erasePoints: erasePts, eraseRadius })],
        onCommit: () => {
          slot.position = ptsRes.last ?? slot.position;
          if (nextSize !== undefined) slot.size = nextSize;
          slot.down = gesture === 'down' || gesture === 'hold';
        },
      };
    }

    // 5. Drawing pens (`pen` .. `pen7` and `bg` highlighter strokes)
    const ptsRes = resolveInkPoints(command.points, slot.position);
    if (!ptsRes.ok) {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: ptsRes.reason };
    }
    const effectiveColor = explicitHex ?? slot.color ?? PEN_DEFAULT_COLORS[rawTool] ?? '#007aff';
    const effectiveWidth = nextSize ?? slot.size ?? (rawTool === 'bg' ? 20 : DEFAULT_INK_STROKE_WIDTH_PT);
    const effectiveOpacity = rawTool === 'bg' ? 0.34 : undefined;

    if (gesture === 'move') {
      if (ptsRes.points.length !== 1) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_move_requires_single_point' };
      }
      return {
        ok: true,
        actions: [],
        onCommit: () => {
          slot.position = ptsRes.last;
          slot.color = effectiveColor;
          slot.size = effectiveWidth;
          if (nextSpeed !== undefined) slot.speed = nextSpeed;
          slot.down = false;
          slot.strokeId = undefined;
          slot.strokePoints = [];
        },
      };
    }

    if (gesture === 'lift') {
      if (ptsRes.points.length > 1) {
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'ink_lift_accepts_at_most_one_point' };
      }
      const finalPts = slot.down && slot.strokePoints.length > 0
        ? [...slot.strokePoints, ...ptsRes.points]
        : ptsRes.points;
      const strokeId = slot.strokeId ?? commandId;
      const actions: CompactDslActionDescriptor[] = [];
      let committedItem: Row | undefined;
      if (finalPts.length === 1) {
        committedItem = {
          id: strokeId,
          shape: 'ring',
          x: finalPts[0]!.x,
          y: finalPts[0]!.y,
          radius: Math.max(3, effectiveWidth),
          color: effectiveColor,
          width: effectiveWidth,
          ...(effectiveOpacity !== undefined ? { opacity: effectiveOpacity } : {}),
        };
        actions.push(mk('guide', { items: [committedItem] }));
      } else if (finalPts.length >= 2) {
        committedItem = {
          id: strokeId,
          shape: 'stroke',
          points: finalPts,
          color: effectiveColor,
          width: effectiveWidth,
          ...(effectiveOpacity !== undefined ? { opacity: effectiveOpacity } : {}),
        };
        actions.push(mk('guide', { items: [committedItem] }));
      }
      return {
        ok: true,
        actions,
        onCommit: () => {
          if (ptsRes.last) slot.position = ptsRes.last;
          slot.color = effectiveColor;
          slot.size = effectiveWidth;
          if (nextSpeed !== undefined) slot.speed = nextSpeed;
          slot.down = false;
          slot.strokeId = undefined;
          slot.strokePoints = [];
          if (committedItem) this.inkRenderedItems.set(strokeId, committedItem);
        },
      };
    }

    // `stroke` | `down` | `hold`
    const combinedPts = slot.down && slot.strokePoints.length > 0
      ? [...slot.strokePoints, ...ptsRes.points]
      : (ptsRes.points.length > 0 ? ptsRes.points : (slot.position && (gesture === 'down' || gesture === 'hold') ? [slot.position] : []));
    if (combinedPts.length === 0) {
      return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_ink_points' };
    }
    const keepDown = gesture === 'down' || gesture === 'hold';
    const strokeId = (slot.down && slot.strokeId) ? slot.strokeId : commandId;
    const item: Row = combinedPts.length === 1
      ? {
        id: strokeId,
        shape: 'ring',
        x: combinedPts[0]!.x,
        y: combinedPts[0]!.y,
        radius: Math.max(3, effectiveWidth),
        color: effectiveColor,
        width: effectiveWidth,
        ...(effectiveOpacity !== undefined ? { opacity: effectiveOpacity } : {}),
      }
      : {
        id: strokeId,
        shape: 'stroke',
        points: combinedPts,
        color: effectiveColor,
        width: effectiveWidth,
        ...(effectiveOpacity !== undefined ? { opacity: effectiveOpacity } : {}),
      };
    return {
      ok: true,
      actions: [mk('guide', { items: [item] })],
      onCommit: () => {
        slot.position = ptsRes.last ?? combinedPts[combinedPts.length - 1];
        slot.color = effectiveColor;
        slot.size = effectiveWidth;
        if (nextSpeed !== undefined) slot.speed = nextSpeed;
        slot.down = keepDown;
        slot.strokeId = keepDown ? strokeId : undefined;
        slot.strokePoints = keepDown ? combinedPts : [];
        this.inkRenderedItems.set(strokeId, item);
      },
    };
  }

  private translateCommand(
    readyType: string,
    command: Row,
    commandId = '',
  ):
    | {
      ok: true;
      actions: CompactDslActionDescriptor[];
      output?: Row;
      textBytes?: number;
      onCommit?: () => void;
    }
    | {
      ok: false;
      status: CommandReceiptStatus;
      code: string;
      reason?: string;
    } {
    const mk = (
      kind: CompactDslActionDescriptor['kind'],
      payload: Row,
      requiresConfirmation = false,
    ): CompactDslActionDescriptor => ({
      kind,
      payload,
      requiresConfirmation,
      rawLine: kind,
    });

    const hasExplicitCoords = 'at' in command || 'absolute' in command || 'x' in command || 'y' in command;
    const explicitPt = hasExplicitCoords ? point(command.at ?? command.absolute ?? command) : undefined;

    switch (readyType) {
      case 'computer.move': {
        const resolved = resolveMovePoint(command, this.cursor);
        if (!resolved.point || resolved.invalid) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_move_coordinates' };
        }
        const target = resolved.point;
        const dragButton = this.heldButtons.values().next().value;
        const action = dragButton
          ? mk('mouse_move', { x: target.x, y: target.y, button: dragButton })
          : mk('move', { x: target.x, y: target.y });
        return {
          ok: true,
          actions: [action],
          onCommit: () => {
            this.cursor = target;
          },
        };
      }

      case 'computer.click':
      case 'computer.double_click':
      case 'computer.triple_click':
      case 'computer.right_click':
      case 'computer.middle_click': {
        if (this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_click_coordinates' }
            : { ok: false, status: 'skipped', code: 'cancelled', reason: 'missing_cursor_position' };
        }
        const defaultButton = readyType === 'computer.right_click'
          ? 'right'
          : (readyType === 'computer.middle_click' ? 'middle' : 'left');
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : defaultButton;
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_mouse_button' };
        }
        const forcedCount = readyType === 'computer.double_click'
          ? 2
          : (readyType === 'computer.triple_click' ? 3 : finiteNumber(command.count ?? command.click_count ?? command.clicks));
        const clickCount = this.nextClickCount(target.x, target.y, button, forcedCount);
        return {
          ok: true,
          actions: [mk('click', { x: target.x, y: target.y, button, clickCount })],
          onCommit: () => {
            this.cursor = target;
          },
        };
      }

      case 'computer.drag': {
        if ('from' in command || 'to' in command) {
          const from = point(command.from) ?? this.cursor;
          const to = point(command.to);
          if (!from || !to) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_drag_endpoints' };
          return {
            ok: true,
            actions: [mk('drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y })],
            onCommit: () => {
              this.cursor = to;
            },
          };
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : 'left';
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        if (this.heldButtons.has(button)) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        return {
          ok: true,
          actions: [mk('mouse_down', { x: target.x, y: target.y, button })],
          onCommit: () => {
            this.heldButtons.add(button);
            this.cursor = target;
          },
        };
      }

      case 'computer.down':
      case 'computer.mouse_down': {
        if ('key' in command || 'keys' in command) {
          return this.translateCommand('computer.hold', command);
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : 'left';
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        if (this.heldButtons.has(button)) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        return {
          ok: true,
          actions: [mk('mouse_down', { x: target.x, y: target.y, button })],
          onCommit: () => {
            this.heldButtons.add(button);
            this.cursor = target;
          },
        };
      }

      case 'computer.up':
      case 'computer.mouse_up': {
        if ('key' in command || 'keys' in command) {
          return this.translateCommand('computer.release', command);
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : (this.heldButtons.values().next().value ?? 'left');
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        return {
          ok: true,
          actions: [mk('mouse_up', { ...(target ? { x: target.x, y: target.y } : {}), button })],
          onCommit: () => {
            this.heldButtons.delete(button);
            if (target) this.cursor = target;
          },
        };
      }

      case 'computer.scroll': {
        if (hasExplicitCoords && !explicitPt) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_scroll_coordinates' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        let dx = finiteNumber(command.dx ?? command.delta_x ?? 0);
        let dy = finiteNumber(command.dy ?? command.delta_y ?? 0);
        if (typeof command.direction === 'string') {
          const amount = Math.abs(finiteNumber(command.amount ?? command.clicks ?? 180) ?? 180);
          const dir = command.direction.toLowerCase();
          if (dir === 'down') dy = -amount;
          else if (dir === 'up') dy = amount;
          else if (dir === 'right') dx = -amount;
          else if (dir === 'left') dx = amount;
        }
        if (dx === undefined || dy === undefined) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_scroll_delta' };
        }
        return {
          ok: true,
          actions: [mk('scroll', { ...(target ? { x: target.x, y: target.y } : {}), deltaX: dx, deltaY: dy })],
          onCommit: () => {
            if (target) this.cursor = target;
          },
        };
      }

      case 'computer.hold': {
        const keys = extractKeyList(command.key ?? command.keys ?? command.modifier ?? command.character);
        if (!keys) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_hold_key' };
        for (const k of keys) {
          if (this.heldKeys.has(normalizeHeldKeyToken(k))) {
            return { ok: false, status: 'failed', code: 'key_already_held' };
          }
        }
        return {
          ok: true,
          actions: keys.map(k => {
            const helperKey = toHelperKeyToken(k);
            return mk('key_down', { key: helperKey, combo: helperKey });
          }),
          onCommit: () => {
            for (const k of keys) this.recordHeldKey(k);
          },
        };
      }

      case 'computer.press': {
        const keys = extractKeyList(command.key ?? command.character ?? command.combo ?? command.keys);
        if (!keys) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_press_key' };
        if (keys.length === 1 && this.heldKeys.has(normalizeHeldKeyToken(keys[0]!))) {
          return { ok: false, status: 'failed', code: 'key_already_held' };
        }
        const helperCombo = keys.map(toHelperKeyToken).join('+');
        const helperHeldMods = this.heldModifiers.map(toHelperModifierKey);
        const fullCombo = helperHeldMods.length > 0 && !helperCombo.includes('+')
          ? [...helperHeldMods, helperCombo].join('+')
          : helperCombo;
        return {
          ok: true,
          actions: [mk('key', { combo: fullCombo, key: fullCombo })],
        };
      }

      case 'computer.release': {
        const keys = extractKeyList(command.key ?? command.keys ?? command.modifier);
        if (keys) {
          return {
            ok: true,
            actions: keys.map(k => {
              const helperKey = toHelperKeyToken(k);
              return mk('key_up', { key: helperKey, combo: helperKey });
            }),
            onCommit: () => {
              for (const k of keys) this.removeHeldKey(k);
            },
          };
        }
        if (typeof command.button === 'string') {
          const button = command.button.toLowerCase();
          if (button !== 'left' && button !== 'right' && button !== 'middle') {
            return { ok: false, status: 'failed', code: 'invalid_command' };
          }
          return {
            ok: true,
            actions: [mk('mouse_up', { ...(this.cursor ? { x: this.cursor.x, y: this.cursor.y } : {}), button })],
            onCommit: () => {
              this.heldButtons.delete(button);
            },
          };
        }
        return {
          ok: true,
          actions: [mk('release_held', {})],
          onCommit: () => {
            this.clearAllHeldState();
          },
        };
      }

      case 'computer.hotkey': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        const raw = command.name ?? command.hotkey ?? command.key ?? command.combo ?? command.keys;
        if (typeof raw === 'string' && raw.trim() && raw.length <= 100) {
          const resolvedSymbolic = resolveSymbolicHotkeyName(raw);
          if (resolvedSymbolic) {
            return {
              ok: true,
              actions: [mk('symbolic_hotkey', { hotkey: resolvedSymbolic, name: resolvedSymbolic })],
            };
          }
          return {
            ok: true,
            actions: [mk('key', { combo: raw.trim() })],
          };
        }
        const keys = extractKeyList(raw);
        if (keys) {
          const joined = keys.join('+');
          return {
            ok: true,
            actions: [mk('key', { combo: joined })],
          };
        }
        return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_hotkey' };
      }

      case 'computer.text':
      case 'computer.type': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        if (typeof command.text !== 'string' || command.text.length > 8192) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_text_payload' };
        }
        const textBytes = Buffer.byteLength(command.text, 'utf8');
        if (command.text.length === 0) {
          return { ok: true, actions: [], textBytes };
        }
        return {
          ok: true,
          actions: [mk('type', { text: command.text })],
          textBytes,
        };
      }

      case 'computer.open_app':
      case 'computer.activate':
      case 'computer.focus_app': {
        const appName = command.name ?? command.app ?? command.bundle_id ?? command.target;
        if (typeof appName !== 'string' || !appName.trim() || appName.length > 256) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_app_target' };
        }
        const kind = readyType === 'computer.focus_app' ? 'focus_app' : 'open_app';
        return {
          ok: true,
          actions: [mk(kind, { app: appName.trim() })],
        };
      }

      case 'computer.sleep': {
        const rawMs = finiteNumber(command.ms ?? command.duration_ms)
          ?? (finiteNumber(command.seconds) !== undefined ? finiteNumber(command.seconds)! * 1000 : undefined);
        if (rawMs === undefined || rawMs < 0 || rawMs > 10_000) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'sleep_duration_out_of_range' };
        }
        return {
          ok: true,
          actions: [mk('wait', { durationMs: Math.round(rawMs) })],
        };
      }

      case 'computer.wait': {
        let durationMs = finiteNumber(command.ms ?? command.duration_ms);
        const ts = finiteNumber(command.timestamp ?? command.until_ms ?? command.until);
        if (durationMs === undefined && ts !== undefined) {
          if (ts > 1_000_000_000_000) {
            durationMs = Math.max(0, ts - Date.now());
          } else if (ts > 1_000_000_000) {
            durationMs = Math.max(0, ts * 1000 - Date.now());
          } else {
            const uptimeSec = process.uptime();
            durationMs = Math.max(0, (ts - uptimeSec) * 1000);
          }
          durationMs = Math.min(10_000, durationMs);
        }
        if (durationMs === undefined) durationMs = 250;
        if (durationMs < 0 || durationMs > 10_000) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'wait_duration_out_of_range' };
        }
        return {
          ok: true,
          actions: [mk('wait', { durationMs: Math.round(durationMs) })],
        };
      }

      case 'computer.confirm': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        const label = command.text ?? command.title ?? command.action ?? command.label;
        if (typeof label !== 'string' || !label.trim()) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_confirm_label' };
        }
        const at = explicitPt ?? this.cursor;
        const timeoutMs = typeof command.ms === 'number' && command.ms > 0 ? Math.min(15_000, command.ms) : 10_000;
        return {
          ok: true,
          actions: [
            mk(
              'confirm',
              {
                ...(at ? { x: at.x, y: at.y } : {}),
                label: label.slice(0, 300),
                review: true,
                timeoutMs,
              },
              true,
            ),
          ],
          onCommit: () => {
            if (at) this.cursor = at;
          },
        };
      }

      case 'computer.label': {
        const at = point(command.at) ?? point(command);
        const text = typeof command.text === 'string' ? command.text : '';
        if (!at || !text.trim() || text.length > 4000) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: !at ? 'missing_label_at' : 'invalid_label_text' };
        }
        const ds = extractDrawingStyle(command);
        const labelId = ds.id ?? commandId ?? randomUUID();
        const resolvedTextStyle = ds.textStyle ?? (ds.fontSizePx ? undefined : 'body');
        const labelItem: Row = {
          id: labelId,
          shape: 'ink_platter',
          x: at.x,
          y: at.y,
          label: text.slice(0, 4000),
          ...(ds.fontSizePx ? { fontSizePx: ds.fontSizePx } : {}),
          ...(resolvedTextStyle ? { textStyle: resolvedTextStyle } : {}),
          ...(ds.emphasized !== undefined ? { emphasized: ds.emphasized } : {}),
          ...(ds.fontFamily ? { fontFamily: ds.fontFamily } : {}),
          ...(ds.color ? { color: ds.color, textColor: ds.color } : {}),
          backgroundMode: 'system',
        };
        return {
          ok: true,
          actions: [
            mk('guide', {
              items: [labelItem],
              ...(this.replaceNextText ? { replaceText: true } : {}),
              ...(this.previewLayers.has(commandId ?? '') ? { finishPreview: commandId } : {}),
            }),
          ],
          textBytes: Buffer.byteLength(text, 'utf8'),
          onCommit: () => {
            this.commitTextBoundary();
            this.inkRenderedItems.set(labelId, labelItem);
          },
        };
      }

      case 'computer.box':
      case 'computer.rect': {
        const geom = parseRectGeometry(command);
        if (!geom) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_rect_geometry' };
        const ds = extractDrawingStyle(command);
        const color = ds.strokeColor ?? ds.color;
        return {
          ok: true,
          actions: [
            mk('guide', {
              ...(ds.id ? { id: ds.id } : {}),
              shape: 'box',
              ...geom,
              ...(color ? { color } : {}),
              ...(ds.width !== undefined ? { strokeWidth: ds.width } : {}),
              ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.fill':
      case 'computer.platter': {
        const geom = parseRectGeometry(command);
        if (!geom) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_fill_geometry' };
        const ds = extractDrawingStyle(command);
        const color = ds.fillColor ?? ds.color;
        return {
          ok: true,
          actions: [
            mk('guide', {
              ...(ds.id ? { id: ds.id } : {}),
              shape: 'marker',
              ...geom,
              ...(color ? { color } : {}),
              opacity: ds.opacity ?? (readyType === 'computer.platter' ? 0.45 : 0.28),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.line': {
        let pts = parsePointArray(command.points);
        if (pts.length < 2) {
          const p0 = point(command.from ?? command.start ?? { x: command.x1, y: command.y1 });
          const p1 = point(command.to ?? command.end ?? { x: command.x2, y: command.y2 });
          if (p0 && p1) pts = [p0, p1];
        }
        if (pts.length < 2) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_line_endpoints' };
        const ds = extractDrawingStyle(command);
        const color = ds.strokeColor ?? ds.color;
        return {
          ok: true,
          actions: [
            mk('guide', {
              ...(ds.id ? { id: ds.id } : {}),
              shape: command.arrow === true ? 'arrow' : 'stroke',
              points: pts,
              ...(color ? { color } : {}),
              ...(ds.width !== undefined ? { width: ds.width } : {}),
              ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.circle': {
        const center = point(command.at ?? command.center ?? command);
        const radius = finiteNumber(command.radius ?? command.r);
        if (!center || radius === undefined || radius <= 0) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_circle_geometry' };
        }
        const ds = extractDrawingStyle(command);
        const color = ds.strokeColor ?? ds.color;
        return {
          ok: true,
          actions: [
            mk('guide', {
              ...(ds.id ? { id: ds.id } : {}),
              shape: 'ring',
              x: center.x,
              y: center.y,
              radius,
              ...(color ? { color } : {}),
              ...(ds.width !== undefined ? { width: ds.width } : {}),
              ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.arc': {
        const center = point(command.at ?? command.center ?? command);
        const radius = finiteNumber(command.radius ?? command.r);
        const hasExplicitDeg = command.start_degrees !== undefined
          || command.end_degrees !== undefined
          || command.startDegrees !== undefined
          || command.endDegrees !== undefined;
        const startAngle = finiteNumber(
          command.start_degrees ?? command.startDegrees ?? command.start_angle ?? command.startAngle ?? command.from_angle,
        ) ?? 0;
        const sweep = finiteNumber(command.sweep ?? command.angle);
        const endAngle = finiteNumber(
          command.end_degrees ?? command.endDegrees ?? command.end_angle ?? command.endAngle ?? command.to_angle,
        ) ?? (sweep !== undefined ? startAngle + sweep : undefined);
        if (!center || radius === undefined || radius <= 0 || endAngle === undefined) {
          return { ok: false, status: 'failed', code: 'invalid_command', reason: 'invalid_arc_geometry' };
        }
        const points = discretizeArc(center.x, center.y, radius, startAngle, endAngle, hasExplicitDeg || command.degrees === true);
        const ds = extractDrawingStyle(command);
        const arcColor = ds.strokeColor ?? ds.color;
        return {
          ok: true,
          actions: [
            mk('guide', {
              ...(ds.id ? { id: ds.id } : {}),
              shape: 'stroke',
              points,
              ...(arcColor ? { color: arcColor } : {}),
              ...(ds.width !== undefined ? { width: ds.width } : {}),
              ...(ds.opacity !== undefined ? { opacity: ds.opacity } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.polyline':
      case 'computer.ink': {
        if (readyType === 'computer.ink' && command.tool !== undefined) {
          return this.translateInkToolCommand(commandId || randomUUID(), command, mk);
        }
        const ds = extractDrawingStyle(command);
        const baseColor = ds.strokeColor ?? ds.color;
        const baseWidth = ds.width;
        const baseOpacity = ds.opacity;

        const rawEvt = typeof (command.eventType ?? command.event_type ?? command.phase ?? command.action) === 'string'
          ? String(command.eventType ?? command.event_type ?? command.phase ?? command.action).toLowerCase()
          : '';
        if (rawEvt === 'cancel') return { ok: true, actions: [], onCommit: () => this.pauseInk() };
        if (rawEvt === 'clear' || command.clear === true) {
          return { ok: true, actions: [mk('guide', { clear: true })], onCommit: () => this.resetBoard() };
        }

        const items: Row[] = [];
        const pushPointsAsItem = (
          pts: Array<{ x: number; y: number }>,
          strokeObj?: Row,
        ): void => {
          if (pts.length === 0) return;
          const sColor = typeof (strokeObj?.color ?? strokeObj?.strokeColor ?? strokeObj?.stroke_color) === 'string'
            ? String(strokeObj?.color ?? strokeObj?.strokeColor ?? strokeObj?.stroke_color)
            : baseColor;
          const sWidth = finiteNumber(strokeObj?.width ?? strokeObj?.stroke_width) ?? baseWidth ?? DEFAULT_INK_STROKE_WIDTH_PT;
          const sOpacity = finiteNumber(strokeObj?.opacity) ?? baseOpacity;
          if (pts.length === 1) {
            const firstPt = pts[0]!;
            items.push({
              shape: 'ring',
              x: firstPt.x,
              y: firstPt.y,
              radius: Math.max(3, sWidth),
              ...(sColor ? { color: sColor } : {}),
              width: sWidth,
              ...(sOpacity !== undefined ? { opacity: sOpacity } : {}),
            });
            return;
          }
          items.push({
            shape: command.arrow === true || strokeObj?.arrow === true ? 'arrow' : 'stroke',
            points: pts,
            ...(sColor ? { color: sColor } : {}),
            width: sWidth,
            ...(sOpacity !== undefined ? { opacity: sOpacity } : {}),
            ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
          });
        };

        const rawStrokes = Array.isArray(command.strokes)
          ? command.strokes
          : (Array.isArray(command.ink)
            ? command.ink
            : (Array.isArray(command.marks)
              ? command.marks
              : (Array.isArray(command.shapes) ? command.shapes : undefined)));
        if (rawStrokes) {
          if (!rawStrokes.length) return { ok: true, actions: [] };
          for (const rawStroke of rawStrokes) {
            const strokeObj = object(rawStroke);
            const pts = parsePointArray(strokeObj ? (strokeObj.points ?? strokeObj.path) : rawStroke);
            if (pts.length >= 1) {
              pushPointsAsItem(pts, strokeObj);
            } else if (strokeObj) {
              const single = point(strokeObj.point ?? strokeObj.at ?? strokeObj);
              if (single) pushPointsAsItem([single], strokeObj);
            }
          }
        }

        if (command.stroke !== undefined) {
          const strokeObj = object(command.stroke);
          const pts = parsePointArray(strokeObj ? (strokeObj.points ?? strokeObj.path) : command.stroke);
          if (pts.length >= 1) {
            pushPointsAsItem(pts, strokeObj);
          } else if (strokeObj) {
            const single = point(strokeObj.point ?? strokeObj.at ?? strokeObj);
            if (single) pushPointsAsItem([single], strokeObj);
          }
        }

        const directPts = parsePointArray(command.points ?? command.path);
        if (directPts.length >= 1) {
          pushPointsAsItem(directPts);
        }

        const eventPt = point(command.point ?? command.at ?? command);
        if (rawEvt || (items.length === 0 && eventPt)) {
          if (rawEvt === 'begin' || rawEvt === 'start' || rawEvt === 'down') {
            this.liveInkPoints = eventPt ? [eventPt] : [];
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
          } else if (rawEvt === 'move' || rawEvt === 'append' || rawEvt === 'update') {
            if (eventPt) this.liveInkPoints.push(eventPt);
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
          } else if (rawEvt === 'end' || rawEvt === 'up' || rawEvt === 'finish') {
            if (eventPt) this.liveInkPoints.push(eventPt);
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
            this.liveInkPoints = [];
          } else if (eventPt) {
            pushPointsAsItem([eventPt]);
          }
        }

        if (items.length === 0) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_polyline_points' };
        if (ds.id && items.length === 1) {
          items[0]!.id = ds.id;
        }
        return {
          ok: true,
          actions: [mk('guide', { items })],
        };
      }

      case 'computer.angle': {
        if (typeof command.degrees === 'number' || (command.degrees !== undefined && typeof command.degrees !== 'boolean')) {
          const degVal = finiteNumber(command.degrees);
          if (degVal === undefined || degVal < -360 || degVal > 360) {
            return { ok: false, status: 'failed', code: 'invalid_command', reason: 'angle_out_of_range' };
          }
          return {
            ok: true,
            actions: [
              mk('pointer_angle', {
                degrees: degVal,
                ...(this.cursor ? { x: this.cursor.x, y: this.cursor.y } : {}),
              }),
            ],
            onCommit: () => {
              this.cursorAngleDegrees = degVal;
            },
          };
        }
        const vertex = point(command.vertex ?? command.at ?? command.center ?? command);
        let p1 = point(command.from ?? command.p1 ?? command.ray1 ?? command.a);
        let p2 = point(command.to ?? command.p2 ?? command.ray2 ?? command.b);
        const radius = finiteNumber(command.radius ?? command.r) ?? 40;
        const startA = finiteNumber(command.start_angle ?? command.startAngle);
        const endA = finiteNumber(command.end_angle ?? command.endAngle);
        if (vertex && (!p1 || !p2) && startA !== undefined && endA !== undefined) {
          const isDeg = command.degrees === true || Math.abs(startA) > Math.PI * 2 + 0.01 || Math.abs(endA) > Math.PI * 2 + 0.01;
          const r1 = isDeg ? (startA * Math.PI) / 180 : startA;
          const r2 = isDeg ? (endA * Math.PI) / 180 : endA;
          p1 = { x: vertex.x + Math.cos(r1) * radius * 1.8, y: vertex.y + Math.sin(r1) * radius * 1.8 };
          p2 = { x: vertex.x + Math.cos(r2) * radius * 1.8, y: vertex.y + Math.sin(r2) * radius * 1.8 };
        }
        if (!vertex || !p1 || !p2) return { ok: false, status: 'failed', code: 'invalid_command', reason: 'missing_angle_parameters' };
        const a1 = Math.atan2(p1.y - vertex.y, p1.x - vertex.x);
        const a2 = Math.atan2(p2.y - vertex.y, p2.x - vertex.x);
        const arcRadius = Math.max(12, Math.min(radius, Math.hypot(p1.x - vertex.x, p1.y - vertex.y) * 0.45));
        const arcPts = discretizeArc(vertex.x, vertex.y, arcRadius, a1, a2, false);
        const deg = Math.round((Math.abs(a2 - a1) * 180) / Math.PI);
        const ds = extractDrawingStyle(command);
        const color = ds.strokeColor ?? ds.color;
        const label = typeof command.label === 'string' ? command.label.slice(0, 120) : `${deg}°`;
        return {
          ok: true,
          actions: [
            mk('guide', {
              items: [
                { shape: 'stroke', points: [vertex, p1], ...(color ? { color } : {}) },
                { shape: 'stroke', points: [vertex, p2], ...(color ? { color } : {}) },
                { shape: 'stroke', points: arcPts, ...(color ? { color } : {}), label },
              ],
            }),
          ],
        };
      }

      case 'computer.annotations.clear':
      case 'computer.clear': {
        return {
          ok: true,
          actions: [mk('guide', { clear: true })],
          onCommit: () => {
            this.resetBoard();
          },
        };
      }

      case 'computer.canvas': {
        const id = typeof (command.id ?? command.canvas_id) === 'string' && String(command.id ?? command.canvas_id).trim()
          ? String(command.id ?? command.canvas_id).trim().slice(0, 120)
          : 'default';
        const opRaw = typeof (command.action ?? command.op) === 'string'
          ? String(command.action ?? command.op).toLowerCase()
          : (command.visible === false ? 'close' : 'open');
        const visible = opRaw !== 'close' && opRaw !== 'destroy' && opRaw !== 'hide' && command.visible !== false;
        const geom = parseRectGeometry(command);
        const prev = this.canvases.get(id);
        const record: CanvasSurfaceRecord = {
          id,
          title: typeof command.title === 'string' ? command.title.slice(0, 160) : prev?.title,
          x: geom?.x ?? finiteNumber(command.x) ?? prev?.x,
          y: geom?.y ?? finiteNumber(command.y) ?? prev?.y,
          width: geom?.width ?? finiteNumber(command.width) ?? prev?.width,
          height: geom?.height ?? finiteNumber(command.height) ?? prev?.height,
          visible,
        };
        const ink = opRaw === 'clear' ? [] : (Array.isArray(command.ink) ? command.ink : undefined);
        const shapes = opRaw === 'clear' ? [] : (Array.isArray(command.shapes) ? command.shapes : undefined);
        return {
          ok: true,
          actions: [
            mk('canvas', {
              id,
              visible,
              ...(record.title ? { title: record.title } : {}),
              ...(record.x !== undefined ? { x: record.x } : {}),
              ...(record.y !== undefined ? { y: record.y } : {}),
              ...(record.width !== undefined ? { width: record.width } : {}),
              ...(record.height !== undefined ? { height: record.height } : {}),
              ...(typeof command.frosted === 'boolean' ? { frosted: command.frosted } : {}),
              ...(typeof command.tint === 'string' ? { tint: command.tint } : {}),
              ...(ink !== undefined ? { ink } : {}),
              ...(shapes !== undefined ? { shapes } : {}),
            }),
          ],
          output: { canvas_id: id, visible },
          onCommit: () => {
            if (opRaw === 'destroy') {
              this.canvases.delete(id);
            } else {
              this.canvases.set(id, record);
            }
          },
        };
      }

      case 'computer.task.activate':
      case 'computer.task.dismiss':
      case 'computer.task.finish': {
        const taskOp = readyType.slice('computer.task.'.length);
        const rawTaskId = command.task_id ?? command.id;
        const taskId = typeof rawTaskId === 'number' && Number.isFinite(rawTaskId)
          ? String(Math.trunc(rawTaskId))
          : (typeof rawTaskId === 'string' && rawTaskId.trim() ? rawTaskId.trim().slice(0, 120) : undefined);
        const rawTitle = command.title ?? command.label ?? command.summary ?? command.text;
        const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 160) : undefined;
        return {
          ok: true,
          actions: [mk('task', { taskOp, ...(taskId ? { taskId } : {}), ...(title ? { title } : {}) })],
        };
      }

      default:
        return { ok: false, status: 'failed', code: 'unsupported_command', reason: 'unsupported_command_type' };
    }
  }

  private receipt(
    command_id: string,
    status: CommandReceiptStatus,
    options?: { review?: boolean; code?: string; output?: Row; batchSeq?: number; commandType?: string },
  ): void {
    const result: Row = { command_id, status };
    if (status === 'skipped' || status === 'failed') {
      result.code = options?.code ?? (status === 'skipped' ? 'cancelled' : 'execution_failed');
    } else if (options?.review) {
      result.output = { review: 'continued' };
    } else if (options?.output) {
      result.output = options.output;
    }
    const event_id = randomUUID();
    this.recordSentEvent(event_id, {
      eventType: 'computer.command.results',
      ...(options?.batchSeq !== undefined ? { batchSeq: options.batchSeq } : {}),
      ...(options?.commandType ? { commandType: options.commandType } : {}),
    });
    this.sink.send({
      type: 'computer.command.results',
      event_id,
      results: [result],
      held_modifiers: [...this.heldModifiers],
    });
  }
}
