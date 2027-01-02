import { randomUUID } from 'node:crypto';
import {
  DRAWING_LABEL_TEXT_STYLES,
  HELD_MODIFIER_WIRE_NAMES,
  ScreenCommands,
  type HeldModifierWireName,
} from './screen-commands';

type Row = Record<string, unknown>;
type ScreenCommandSink = ConstructorParameters<typeof ScreenCommands>[0];

export type ScreenCoordinateSpace = 'normalized_1000' | 'frame_px';

export interface ScreenFrameDimensions {
  width: number;
  height: number;
}

export interface ScreenToolJsonSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  enum?: readonly string[];
  properties?: Record<string, ScreenToolJsonSchema>;
  required?: readonly string[];
  items?: ScreenToolJsonSchema;
  minimum?: number;
  maximum?: number;
}

export interface ScreenToolDeclaration {
  name: string;
  description: string;
  blocking?: boolean;
  parameters: ScreenToolJsonSchema;
}

export interface OpenAiRealtimeFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: ScreenToolJsonSchema;
}

export interface GeminiLiveFunctionDeclaration {
  name: string;
  description: string;
  behavior: 'BLOCKING' | 'NON_BLOCKING';
  parameters: ScreenToolJsonSchema;
}

export interface ScreenToolCallInput {
  id?: string;
  name: string;
  args: Record<string, unknown> | string | undefined;
  submissionId?: string;
}

export type ScreenToolReceiptStatus = 'succeeded' | 'skipped' | 'failed';

export interface ScreenToolResultReceipt {
  callId: string;
  name: string;
  commandType: string;
  status: ScreenToolReceiptStatus;
  ok: boolean;
  retryable: boolean;
  code?: string;
  reason?: string;
  annotationNotice?: string;
  output?: Record<string, unknown>;
  heldModifiers: HeldModifierWireName[];
}

export interface GeminiLiveToolResponseEnvelope {
  toolResponse: {
    functionResponses: Array<{
      id: string;
      name: string;
      scheduling?: 'SILENT' | 'WHEN_IDLE' | 'INTERRUPT';
      response: Record<string, unknown>;
    }>;
  };
}

export interface QwenRealtimeFunctionCallOutputEnvelope {
  items: Array<{
    type: 'conversation.item.create';
    item: {
      type: 'function_call_output';
      call_id: string;
      output: string;
    };
  }>;
  responseCreate?: {
    type: 'response.create';
  };
}

const DEFAULT_FRAME_DIMENSIONS: ScreenFrameDimensions = {
  width: 1024,
  height: 640,
};

const HELD_MODIFIER_SET = new Set<string>(HELD_MODIFIER_WIRE_NAMES);

export const SCREEN_TOOL_DECLARATIONS: readonly ScreenToolDeclaration[] = [
  {
    name: 'screen_pointer',
    description:
      'Perform pointer interactions on the shared screen (click, double_click, right_click, middle_click, triple_click, move, drag, mouse_down, mouse_up, scroll). Coordinates use a 0..1000 grid anchored at the top-left corner of the current screen frame.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'click',
            'double_click',
            'right_click',
            'middle_click',
            'triple_click',
            'move',
            'drag',
            'mouse_down',
            'mouse_up',
            'scroll',
          ],
          description: 'Pointer operation to perform.',
        },
        x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Horizontal coordinate (0..1000 from left edge).',
        },
        y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Vertical coordinate (0..1000 from top edge).',
        },
        to_x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Drag destination horizontal coordinate (0..1000).',
        },
        to_y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Drag destination vertical coordinate (0..1000).',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button (defaults to left, or right for right_click).',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'Optional explicit click count.',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction when action is scroll.',
        },
        amount: {
          type: 'number',
          description: 'Scroll step magnitude in wheel units (defaults to 180).',
        },
        dx: {
          type: 'number',
          description: 'Horizontal scroll delta when direction is omitted.',
        },
        dy: {
          type: 'number',
          description: 'Vertical scroll delta when direction is omitted.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'screen_keyboard',
    description:
      'Perform keyboard interactions on the focused window (type text, press a key, trigger a hotkey chord or symbolic system hotkey, hold a modifier/key down, or release held inputs).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['type', 'press', 'hotkey', 'hold', 'release'],
          description: 'Keyboard operation to perform.',
        },
        text: {
          type: 'string',
          description: 'Text string to enter when action is type.',
        },
        key: {
          type: 'string',
          description:
            'Key token, plus-joined chord (such as cmd+c or shift+tab), or symbolic hotkey name.',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of keys for press, hotkey, hold, or release.',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Optional mouse button to release when action is release.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'screen_annotate',
    description:
      'Draw non-intrusive visual guidance on the screen overlay (freehand ink strokes, positioned translucent text labels, spoken/floating reply labels without coordinates, highlight boxes, or clear annotations).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['ink', 'label', 'box', 'clear'],
          description: 'Annotation operation to perform.',
        },
        tool: {
          type: 'string',
          enum: [
            'pen',
            'pen2',
            'pen3',
            'pen4',
            'pen5',
            'pen6',
            'pen7',
            'bg',
            'eraser',
            'text1',
            'selection',
          ],
          description: 'Ink tool identifier when action is ink.',
        },
        gesture: {
          type: 'string',
          enum: [
            'stroke',
            'single',
            'down',
            'hold',
            'move',
            'lift',
            'on',
            'off',
            'copy',
            'cut',
            'paste',
          ],
          description: 'Ink gesture phase (defaults to stroke).',
        },
        points: {
          type: 'array',
          description: 'Ordered stroke or anchor points in 0..1000 screen coordinates.',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: 0, maximum: 1000 },
              y: { type: 'number', minimum: 0, maximum: 1000 },
            },
            required: ['x', 'y'],
          },
        },
        x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description:
            'Anchor X coordinate (0..1000) for positioned screen label or box top-left.',
        },
        y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description:
            'Anchor Y coordinate (0..1000) for positioned screen label or box top-left.',
        },
        width: {
          type: 'number',
          minimum: 1,
          maximum: 1000,
          description: 'Box width in 0..1000 coordinates when action is box.',
        },
        height: {
          type: 'number',
          minimum: 1,
          maximum: 1000,
          description: 'Box height in 0..1000 coordinates when action is box.',
        },
        text: {
          type: 'string',
          description: 'Text content for label or ink text1.',
        },
        text_style: {
          type: 'string',
          enum: [...DRAWING_LABEL_TEXT_STYLES],
          description: 'Typography preset for positioned screen labels.',
        },
        emphasized: {
          type: 'boolean',
          description: 'Whether positioned label typography uses bold weight.',
        },
        color: {
          type: 'string',
          description: 'Hex color (#RRGGBB) or named palette token.',
        },
        size: {
          type: 'number',
          description: 'Stroke width in points or explicit font size.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'screen_confirm',
    description:
      'Request explicit in-place user confirmation before an irreversible, destructive, financial, external-send, or security-sensitive action.',
    blocking: true,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Concise description of the action awaiting confirmation.',
        },
        x: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Optional target X coordinate (0..1000) to anchor the prompt.',
        },
        y: {
          type: 'number',
          minimum: 0,
          maximum: 1000,
          description: 'Optional target Y coordinate (0..1000) to anchor the prompt.',
        },
        ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 15000,
          description: 'Optional confirmation timeout in milliseconds (defaults to 10000).',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'screen_session',
    description:
      'Manage live screen collaboration flow (wait briefly for UI transitions, inspect fresh frame state, open or focus an application, update task summary pill, stop current actions, or hang up the call).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'wait',
            'inspect',
            'open_app',
            'focus_app',
            'task_activate',
            'task_dismiss',
            'task_finish',
            'stop',
            'hangup',
          ],
          description: 'Session or task lifecycle operation.',
        },
        ms: {
          type: 'integer',
          minimum: 0,
          maximum: 10000,
          description: 'Wait duration in milliseconds when action is wait.',
        },
        app: {
          type: 'string',
          description: 'Application name or bundle identifier for open_app or focus_app.',
        },
        task_id: {
          type: 'string',
          description: 'Task identifier for task_activate, task_dismiss, or task_finish.',
        },
        title: {
          type: 'string',
          description: 'Short task summary title shown in the floating status bar.',
        },
      },
      required: ['action'],
    },
  },
] as const;

export function formatOpenAiRealtimeScreenTools(
  declarations: readonly ScreenToolDeclaration[] = SCREEN_TOOL_DECLARATIONS,
): OpenAiRealtimeFunctionTool[] {
  return declarations.map(decl => ({
    type: 'function',
    name: decl.name,
    description: decl.description,
    parameters: decl.parameters,
  }));
}

export function formatGeminiLiveScreenFunctionDeclarations(options?: {
  defaultBehavior?: 'BLOCKING' | 'NON_BLOCKING';
  declarations?: readonly ScreenToolDeclaration[];
}): GeminiLiveFunctionDeclaration[] {
  const defaultBehavior = options?.defaultBehavior ?? 'BLOCKING';
  const declarations = options?.declarations ?? SCREEN_TOOL_DECLARATIONS;
  return declarations.map(decl => ({
    name: decl.name,
    description: decl.description,
    behavior: decl.blocking ? 'BLOCKING' : defaultBehavior,
    parameters: decl.parameters,
  }));
}

function asObject(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeFrameDimensions(
  frame?: ScreenFrameDimensions,
): ScreenFrameDimensions {
  const width =
    frame && Number.isFinite(frame.width) && frame.width >= 1
      ? Math.floor(frame.width)
      : DEFAULT_FRAME_DIMENSIONS.width;
  const height =
    frame && Number.isFinite(frame.height) && frame.height >= 1
      ? Math.floor(frame.height)
      : DEFAULT_FRAME_DIMENSIONS.height;
  return { width, height };
}

export function denormalizeScreenPoint(
  rawX: unknown,
  rawY: unknown,
  options?: {
    coordinateSpace?: ScreenCoordinateSpace;
    frame?: ScreenFrameDimensions;
  },
):
  | { ok: true; point: { x: number; y: number } }
  | { ok: false; code: 'invalid_coordinates'; reason: string } {
  const x = asFiniteNumber(rawX);
  const y = asFiniteNumber(rawY);
  if (x === undefined || y === undefined) {
    return {
      ok: false,
      code: 'invalid_coordinates',
      reason: 'non_numeric_coordinates',
    };
  }
  const space = options?.coordinateSpace ?? 'normalized_1000';
  const frame = normalizeFrameDimensions(options?.frame);
  if (space === 'frame_px') {
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
      return {
        ok: false,
        code: 'invalid_coordinates',
        reason: 'frame_coordinates_out_of_bounds',
      };
    }
    return { ok: true, point: { x: Math.round(x), y: Math.round(y) } };
  }
  if (x < 0 || x > 1000 || y < 0 || y > 1000) {
    return {
      ok: false,
      code: 'invalid_coordinates',
      reason: 'normalized_coordinates_out_of_range',
    };
  }
  return {
    ok: true,
    point: {
      x: Math.min(frame.width - 1, Math.max(0, Math.round((x / 1000) * frame.width))),
      y: Math.min(frame.height - 1, Math.max(0, Math.round((y / 1000) * frame.height))),
    },
  };
}

function denormalizeOptionalPoint(
  source: Row,
  xKey: string,
  yKey: string,
  nestedKey: string | undefined,
  options?: {
    coordinateSpace?: ScreenCoordinateSpace;
    frame?: ScreenFrameDimensions;
  },
):
  | { ok: true; point?: { x: number; y: number } }
  | { ok: false; code: 'invalid_coordinates'; reason: string } {
  const nested = nestedKey ? asObject(source[nestedKey]) : undefined;
  if (nested && ('x' in nested || 'y' in nested)) {
    return denormalizeScreenPoint(nested.x, nested.y, options);
  }
  if (nestedKey && Array.isArray(source[nestedKey]) && (source[nestedKey] as unknown[]).length >= 2) {
    const pair = source[nestedKey] as unknown[];
    return denormalizeScreenPoint(pair[0], pair[1], options);
  }
  const hasX = source[xKey] !== undefined;
  const hasY = source[yKey] !== undefined;
  if (!hasX && !hasY) return { ok: true, point: undefined };
  if (!hasX || !hasY) {
    return {
      ok: false,
      code: 'invalid_coordinates',
      reason: 'incomplete_coordinate_pair',
    };
  }
  return denormalizeScreenPoint(source[xKey], source[yKey], options);
}

function denormalizePointArray(
  rawPoints: unknown,
  options?: {
    coordinateSpace?: ScreenCoordinateSpace;
    frame?: ScreenFrameDimensions;
  },
):
  | { ok: true; points: Array<{ x: number; y: number }> }
  | { ok: false; code: 'invalid_coordinates'; reason: string } {
  if (!Array.isArray(rawPoints)) return { ok: true, points: [] };
  const points: Array<{ x: number; y: number }> = [];
  for (const entry of rawPoints) {
    if (Array.isArray(entry) && entry.length >= 2) {
      const converted = denormalizeScreenPoint(entry[0], entry[1], options);
      if (!converted.ok) return converted;
      points.push(converted.point);
      continue;
    }
    const obj = asObject(entry);
    if (!obj) {
      return {
        ok: false,
        code: 'invalid_coordinates',
        reason: 'invalid_point_item',
      };
    }
    const converted = denormalizeScreenPoint(obj.x, obj.y, options);
    if (!converted.ok) return converted;
    points.push(converted.point);
  }
  return { ok: true, points };
}

function denormalizeSpan(
  rawSpan: unknown,
  axisMax: number,
  originPx: number,
  coordinateSpace: ScreenCoordinateSpace,
):
  | { ok: true; span: number }
  | { ok: false; code: 'invalid_coordinates'; reason: string } {
  const val = asFiniteNumber(rawSpan);
  if (val === undefined || val <= 0) {
    return {
      ok: false,
      code: 'invalid_coordinates',
      reason: 'non_positive_box_dimension',
    };
  }
  if (coordinateSpace === 'frame_px') {
    if (originPx + val > axisMax) {
      return {
        ok: false,
        code: 'invalid_coordinates',
        reason: 'box_exceeds_frame_bounds',
      };
    }
    return { ok: true, span: Math.max(4, Math.round(val)) };
  }
  if (val > 1000) {
    return {
      ok: false,
      code: 'invalid_coordinates',
      reason: 'normalized_box_dimension_out_of_range',
    };
  }
  const available = Math.max(1, axisMax - originPx);
  return {
    ok: true,
    span: Math.min(available, Math.max(4, Math.round((val / 1000) * axisMax))),
  };
}

export interface TranslateScreenToolOptions {
  coordinateSpace?: ScreenCoordinateSpace;
  frame?: ScreenFrameDimensions;
}

export type TranslatedScreenToolCommand =
  | {
      ok: true;
      commandType: string;
      command: Record<string, unknown>;
    }
  | {
      ok: false;
      commandType?: string;
      code: string;
      reason: string;
    };

const FLAT_TOOL_ALIAS_MAP: Record<string, { group: string; action: string }> = {
  screen_click: { group: 'screen_pointer', action: 'click' },
  screen_double_click: { group: 'screen_pointer', action: 'double_click' },
  screen_right_click: { group: 'screen_pointer', action: 'right_click' },
  screen_middle_click: { group: 'screen_pointer', action: 'middle_click' },
  screen_triple_click: { group: 'screen_pointer', action: 'triple_click' },
  screen_move: { group: 'screen_pointer', action: 'move' },
  screen_drag: { group: 'screen_pointer', action: 'drag' },
  screen_mouse_down: { group: 'screen_pointer', action: 'mouse_down' },
  screen_mouse_up: { group: 'screen_pointer', action: 'mouse_up' },
  screen_scroll: { group: 'screen_pointer', action: 'scroll' },
  screen_type: { group: 'screen_keyboard', action: 'type' },
  screen_text: { group: 'screen_keyboard', action: 'type' },
  screen_press: { group: 'screen_keyboard', action: 'press' },
  screen_hotkey: { group: 'screen_keyboard', action: 'hotkey' },
  screen_hold: { group: 'screen_keyboard', action: 'hold' },
  screen_release: { group: 'screen_keyboard', action: 'release' },
  screen_ink: { group: 'screen_annotate', action: 'ink' },
  screen_label: { group: 'screen_annotate', action: 'label' },
  screen_box: { group: 'screen_annotate', action: 'box' },
  screen_clear: { group: 'screen_annotate', action: 'clear' },
  screen_wait: { group: 'screen_session', action: 'wait' },
  screen_sleep: { group: 'screen_session', action: 'wait' },
  screen_inspect: { group: 'screen_session', action: 'inspect' },
  screen_open_app: { group: 'screen_session', action: 'open_app' },
  screen_focus_app: { group: 'screen_session', action: 'focus_app' },
  screen_task: { group: 'screen_session', action: 'task' },
  screen_stop: { group: 'screen_session', action: 'stop' },
  screen_hangup: { group: 'screen_session', action: 'hangup' },
};

function parseToolArgs(
  rawArgs: Record<string, unknown> | string | undefined,
): { ok: true; args: Row } | { ok: false; code: string; reason: string } {
  if (rawArgs === undefined) return { ok: true, args: {} };
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, args: {} };
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = asObject(parsed);
      if (!obj) {
        return {
          ok: false,
          code: 'invalid_arguments',
          reason: 'arguments_must_be_json_object',
        };
      }
      return { ok: true, args: obj };
    } catch {
      return {
        ok: false,
        code: 'invalid_arguments',
        reason: 'malformed_json_arguments',
      };
    }
  }
  const obj = asObject(rawArgs);
  if (!obj) {
    return {
      ok: false,
      code: 'invalid_arguments',
      reason: 'arguments_must_be_object',
    };
  }
  return { ok: true, args: obj };
}

export function translateScreenToolCallToCommand(
  call: Pick<ScreenToolCallInput, 'name' | 'args'>,
  options?: TranslateScreenToolOptions,
): TranslatedScreenToolCommand {
  const parsedArgs = parseToolArgs(call.args);
  if (!parsedArgs.ok) return parsedArgs;
  const rawName = typeof call.name === 'string' ? call.name.trim() : '';
  if (!rawName) {
    return {
      ok: false,
      code: 'unsupported_tool',
      reason: 'missing_tool_name',
    };
  }

  const normalizedName = rawName.toLowerCase().replace(/[\s-]+/g, '_');
  const coordinateSpace = options?.coordinateSpace ?? 'normalized_1000';
  const frame = normalizeFrameDimensions(options?.frame);
  const coordOpts = { coordinateSpace, frame };

  // Support direct `computer.*` pass-through aliases with coordinate normalization when applicable.
  if (normalizedName.startsWith('computer.')) {
    const sub = normalizedName.slice('computer.'.length);
    const mapped = FLAT_TOOL_ALIAS_MAP[`screen_${sub}`];
    if (mapped) {
      return translateGroupedScreenTool(
        mapped.group,
        mapped.action,
        parsedArgs.args,
        coordOpts,
      );
    }
    if (sub === 'confirm') {
      return translateConfirmTool(parsedArgs.args, coordOpts);
    }
  }

  if (normalizedName === 'screen_confirm' || normalizedName === 'confirm') {
    return translateConfirmTool(parsedArgs.args, coordOpts);
  }

  const flatAlias = FLAT_TOOL_ALIAS_MAP[normalizedName];
  if (flatAlias) {
    return translateGroupedScreenTool(
      flatAlias.group,
      flatAlias.action,
      parsedArgs.args,
      coordOpts,
    );
  }

  const action =
    typeof parsedArgs.args.action === 'string'
      ? parsedArgs.args.action.trim().toLowerCase().replace(/[\s-]+/g, '_')
      : '';
  return translateGroupedScreenTool(normalizedName, action, parsedArgs.args, coordOpts);
}

function translateConfirmTool(
  args: Row,
  coordOpts: { coordinateSpace: ScreenCoordinateSpace; frame: ScreenFrameDimensions },
): TranslatedScreenToolCommand {
  const ptRes = denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts);
  if (!ptRes.ok) {
    return { ...ptRes, commandType: 'computer.confirm' };
  }
  const text = args.text ?? args.title ?? args.label ?? args.action;
  if (typeof text !== 'string' || !text.trim()) {
    return {
      ok: false,
      commandType: 'computer.confirm',
      code: 'invalid_command',
      reason: 'missing_confirm_text',
    };
  }
  const ms = asFiniteNumber(args.ms ?? args.timeout_ms);
  return {
    ok: true,
    commandType: 'computer.confirm',
    command: {
      text,
      ...(ptRes.point ? { at: ptRes.point } : {}),
      ...(ms !== undefined ? { ms } : {}),
    },
  };
}

function translateGroupedScreenTool(
  group: string,
  action: string,
  args: Row,
  coordOpts: { coordinateSpace: ScreenCoordinateSpace; frame: ScreenFrameDimensions },
): TranslatedScreenToolCommand {
  switch (group) {
    case 'screen_pointer': {
      switch (action) {
        case 'click':
        case 'double_click':
        case 'right_click':
        case 'middle_click':
        case 'triple_click':
        case 'move':
        case 'mouse_down':
        case 'down':
        case 'mouse_up':
        case 'up': {
          const commandType =
            action === 'down'
              ? 'computer.mouse_down'
              : action === 'up'
                ? 'computer.mouse_up'
                : `computer.${action}`;
          const ptRes = denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts);
          if (!ptRes.ok) return { ...ptRes, commandType };
          const count = asFiniteNumber(args.count ?? args.click_count ?? args.clicks);
          return {
            ok: true,
            commandType,
            command: {
              ...(ptRes.point ? { at: ptRes.point } : {}),
              ...(typeof args.button === 'string' ? { button: args.button } : {}),
              ...(count !== undefined ? { count } : {}),
            },
          };
        }
        case 'drag': {
          const fromRes = denormalizeOptionalPoint(args, 'x', 'y', 'from', coordOpts);
          if (!fromRes.ok) return { ...fromRes, commandType: 'computer.drag' };
          const toRes = denormalizeOptionalPoint(args, 'to_x', 'to_y', 'to', coordOpts);
          if (!toRes.ok) return { ...toRes, commandType: 'computer.drag' };
          return {
            ok: true,
            commandType: 'computer.drag',
            command: {
              ...(fromRes.point && toRes.point
                ? { from: fromRes.point, to: toRes.point }
                : toRes.point
                  ? { to: toRes.point }
                  : fromRes.point
                    ? { at: fromRes.point }
                    : {}),
              ...(typeof args.button === 'string' ? { button: args.button } : {}),
            },
          };
        }
        case 'scroll': {
          const ptRes = denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts);
          if (!ptRes.ok) return { ...ptRes, commandType: 'computer.scroll' };
          const dx = asFiniteNumber(args.dx ?? args.delta_x);
          const dy = asFiniteNumber(args.dy ?? args.delta_y);
          const amount = asFiniteNumber(args.amount ?? args.clicks);
          return {
            ok: true,
            commandType: 'computer.scroll',
            command: {
              ...(ptRes.point ? { at: ptRes.point } : {}),
              ...(typeof args.direction === 'string' ? { direction: args.direction } : {}),
              ...(amount !== undefined ? { amount } : {}),
              ...(dx !== undefined ? { dx } : {}),
              ...(dy !== undefined ? { dy } : {}),
            },
          };
        }
        default:
          return {
            ok: false,
            code: 'invalid_command',
            reason: `unsupported_pointer_action:${action || 'empty'}`,
          };
      }
    }

    case 'screen_keyboard': {
      switch (action) {
        case 'type':
        case 'text': {
          return {
            ok: true,
            commandType: 'computer.type',
            command: {
              ...(args.text !== undefined ? { text: args.text } : {}),
            },
          };
        }
        case 'press': {
          return {
            ok: true,
            commandType: 'computer.press',
            command: {
              ...(args.key !== undefined ? { key: args.key } : {}),
              ...(args.keys !== undefined ? { keys: args.keys } : {}),
              ...(args.combo !== undefined ? { combo: args.combo } : {}),
            },
          };
        }
        case 'hotkey': {
          return {
            ok: true,
            commandType: 'computer.hotkey',
            command: {
              ...(args.key !== undefined ? { key: args.key } : {}),
              ...(args.keys !== undefined ? { keys: args.keys } : {}),
              ...(args.hotkey !== undefined ? { hotkey: args.hotkey } : {}),
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.combo !== undefined ? { combo: args.combo } : {}),
            },
          };
        }
        case 'hold': {
          return {
            ok: true,
            commandType: 'computer.hold',
            command: {
              ...(args.key !== undefined ? { key: args.key } : {}),
              ...(args.keys !== undefined ? { keys: args.keys } : {}),
              ...(args.modifier !== undefined ? { modifier: args.modifier } : {}),
            },
          };
        }
        case 'release': {
          return {
            ok: true,
            commandType: 'computer.release',
            command: {
              ...(args.key !== undefined ? { key: args.key } : {}),
              ...(args.keys !== undefined ? { keys: args.keys } : {}),
              ...(args.modifier !== undefined ? { modifier: args.modifier } : {}),
              ...(typeof args.button === 'string' ? { button: args.button } : {}),
            },
          };
        }
        default:
          return {
            ok: false,
            code: 'invalid_command',
            reason: `unsupported_keyboard_action:${action || 'empty'}`,
          };
      }
    }

    case 'screen_annotate': {
      switch (action) {
        case 'ink': {
          const ptsRes =
            args.points !== undefined
              ? denormalizePointArray(args.points, coordOpts)
              : { ok: true as const, points: undefined };
          if (!ptsRes.ok) return { ...ptsRes, commandType: 'computer.ink' };
          const anchorRes = denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts);
          if (!anchorRes.ok) return { ...anchorRes, commandType: 'computer.ink' };
          const effectivePoints =
            ptsRes.points !== undefined
              ? ptsRes.points
              : anchorRes.point
                ? [anchorRes.point]
                : undefined;
          const rawInkTool =
            typeof args.tool === 'string' ? args.tool.trim().toLowerCase() : 'pen';
          const normalizedInkTool = rawInkTool === 'pen1' ? 'pen' : rawInkTool || 'pen';
          const rawInkGesture =
            typeof args.gesture === 'string' ? args.gesture.trim().toLowerCase() : '';
          const normalizedInkGesture =
            rawInkGesture === 'erase' ? 'stroke' : rawInkGesture;
          return {
            ok: true,
            commandType: 'computer.ink',
            command: {
              tool: normalizedInkTool,
              ...(normalizedInkGesture ? { gesture: normalizedInkGesture } : {}),
              ...(effectivePoints !== undefined ? { points: effectivePoints } : {}),
              ...(typeof args.color === 'string' ? { color: args.color } : {}),
              ...(asFiniteNumber(args.size ?? args.width) !== undefined
                ? { size: asFiniteNumber(args.size ?? args.width) }
                : {}),
              ...(typeof args.text === 'string' ? { text: args.text } : {}),
            },
          };
        }
        case 'label': {
          const hasScreenAnchor =
            args.x !== undefined || args.y !== undefined || args.at !== undefined;
          const ptRes = hasScreenAnchor
            ? denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts)
            : { ok: true as const, point: undefined };
          if (!ptRes.ok) return { ...ptRes, commandType: 'computer.label' };
          return {
            ok: true,
            commandType: 'computer.label',
            command: {
              ...(args.text !== undefined ? { text: args.text } : {}),
              ...(ptRes.point ? { at: ptRes.point } : {}),
              ...(typeof args.text_style === 'string'
                ? { text_style: args.text_style }
                : typeof args.textStyle === 'string'
                  ? { textStyle: args.textStyle }
                  : {}),
              ...(typeof args.emphasized === 'boolean'
                ? { emphasized: args.emphasized }
                : {}),
              ...(typeof args.color === 'string' ? { color: args.color } : {}),
              ...(asFiniteNumber(args.size ?? args.font_size) !== undefined
                ? { font_size: asFiniteNumber(args.size ?? args.font_size) }
                : {}),
            },
          };
        }
        case 'box':
        case 'rect': {
          const ptRes = denormalizeOptionalPoint(args, 'x', 'y', 'at', coordOpts);
          if (!ptRes.ok) return { ...ptRes, commandType: 'computer.box' };
          if (!ptRes.point) {
            return {
              ok: false,
              commandType: 'computer.box',
              code: 'invalid_coordinates',
              reason: 'missing_box_origin',
            };
          }
          const wRes = denormalizeSpan(
            args.width ?? args.w,
            coordOpts.frame.width,
            ptRes.point.x,
            coordOpts.coordinateSpace,
          );
          if (!wRes.ok) return { ...wRes, commandType: 'computer.box' };
          const hRes = denormalizeSpan(
            args.height ?? args.h,
            coordOpts.frame.height,
            ptRes.point.y,
            coordOpts.coordinateSpace,
          );
          if (!hRes.ok) return { ...hRes, commandType: 'computer.box' };
          return {
            ok: true,
            commandType: 'computer.box',
            command: {
              x: ptRes.point.x,
              y: ptRes.point.y,
              width: wRes.span,
              height: hRes.span,
              ...(typeof args.color === 'string' ? { color: args.color } : {}),
              ...(asFiniteNumber(args.size ?? args.stroke_width) !== undefined
                ? { width_stroke: undefined, stroke_width: asFiniteNumber(args.size ?? args.stroke_width) }
                : {}),
              ...(typeof (args.label ?? args.text) === 'string'
                ? { label: String(args.label ?? args.text) }
                : {}),
            },
          };
        }
        case 'clear': {
          return {
            ok: true,
            commandType: 'computer.clear',
            command: {},
          };
        }
        default:
          return {
            ok: false,
            code: 'invalid_command',
            reason: `unsupported_annotate_action:${action || 'empty'}`,
          };
      }
    }

    case 'screen_session': {
      switch (action) {
        case 'wait':
        case 'sleep': {
          const ms = asFiniteNumber(args.ms ?? args.duration_ms);
          return {
            ok: true,
            commandType: 'computer.wait',
            command: {
              ...(ms !== undefined ? { ms } : {}),
            },
          };
        }
        case 'inspect': {
          return {
            ok: true,
            commandType: 'computer.inspect',
            command: {},
          };
        }
        case 'open_app':
        case 'focus_app': {
          return {
            ok: true,
            commandType: `computer.${action}`,
            command: {
              ...(args.app !== undefined ? { app: args.app } : {}),
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.bundle_id !== undefined ? { bundle_id: args.bundle_id } : {}),
            },
          };
        }
        case 'task_activate':
        case 'task_dismiss':
        case 'task_finish':
        case 'task': {
          const rawOp =
            action === 'task'
              ? String(args.op ?? args.task_op ?? 'activate').trim().toLowerCase()
              : action.slice('task_'.length);
          if (rawOp !== 'activate' && rawOp !== 'dismiss' && rawOp !== 'finish') {
            return {
              ok: false,
              code: 'invalid_command',
              reason: `unsupported_task_op:${rawOp}`,
            };
          }
          return {
            ok: true,
            commandType: `computer.task.${rawOp}`,
            command: {
              ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
              ...(args.id !== undefined ? { id: args.id } : {}),
              ...(args.title !== undefined ? { title: args.title } : {}),
            },
          };
        }
        case 'stop': {
          return {
            ok: true,
            commandType: 'computer.stop',
            command: {},
          };
        }
        case 'hangup': {
          return {
            ok: true,
            commandType: 'computer.hangup',
            command: {},
          };
        }
        default:
          return {
            ok: false,
            code: 'invalid_command',
            reason: `unsupported_session_action:${action || 'empty'}`,
          };
      }
    }

    default:
      return {
        ok: false,
        code: 'unsupported_tool',
        reason: `unknown_tool:${group}`,
      };
  }
}

function normalizeHeldModifierArray(raw: unknown): HeldModifierWireName[] {
  if (!Array.isArray(raw)) return [];
  const out: HeldModifierWireName[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && HELD_MODIFIER_SET.has(item)) {
      out.push(item as HeldModifierWireName);
    }
  }
  return out;
}

function serializeReceiptPayload(receipt: ScreenToolResultReceipt): Record<string, unknown> {
  return {
    status: receipt.status,
    ok: receipt.ok,
    retryable: receipt.retryable,
    command_type: receipt.commandType,
    held_modifiers: [...receipt.heldModifiers],
    ...(receipt.code ? { code: receipt.code } : {}),
    ...(receipt.reason ? { reason: receipt.reason } : {}),
    ...(receipt.annotationNotice ? { annotation_notice: receipt.annotationNotice } : {}),
    ...(receipt.output ? { output: receipt.output } : {}),
  };
}

/**
 * Formats receipts into Gemini Live `BidiGenerateContentToolResponse`.
 * Every `response` object is guaranteed non-empty and carries held modifier state
 * plus any pending annotation fade/dismiss notice.
 */
export function formatGeminiToolResponse(
  receipts: ScreenToolResultReceipt | readonly ScreenToolResultReceipt[],
  options?: {
    scheduling?: 'SILENT' | 'WHEN_IDLE' | 'INTERRUPT';
  },
): GeminiLiveToolResponseEnvelope {
  const list = Array.isArray(receipts) ? receipts : [receipts];
  return {
    toolResponse: {
      functionResponses: list.map(receipt => ({
        id: receipt.callId,
        name: receipt.name,
        ...(options?.scheduling ? { scheduling: options.scheduling } : {}),
        response: serializeReceiptPayload(receipt),
      })),
    },
  };
}

/**
 * Formats receipts into Qwen-Omni-Realtime `conversation.item.create`
 * (`function_call_output` with stringified JSON `output`) plus an optional
 * trailing `{ type: 'response.create' }` trigger.
 */
export function formatQwenFunctionCallOutputs(
  receipts: ScreenToolResultReceipt | readonly ScreenToolResultReceipt[],
  options?: {
    triggerResponse?: boolean;
  },
): QwenRealtimeFunctionCallOutputEnvelope {
  const list = Array.isArray(receipts) ? receipts : [receipts];
  const triggerResponse = options?.triggerResponse ?? true;
  return {
    items: list.map(receipt => ({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: receipt.callId,
        output: JSON.stringify(serializeReceiptPayload(receipt)),
      },
    })),
    ...(triggerResponse && list.length > 0
      ? { responseCreate: { type: 'response.create' } }
      : {}),
  };
}

export interface ScreenToolBridgeOptions {
  commands: ScreenCommands;
  coordinateSpace?: ScreenCoordinateSpace;
  getFrameSize?: () => ScreenFrameDimensions | undefined;
}

interface PendingWaiter {
  callId: string;
  name: string;
  commandType: string;
  resolve: (receipt: ScreenToolResultReceipt) => void;
}

/**
 * Stateful bidirectional adapter between Function Calling tool invocations
 * (Gemini Live `toolCall`, Qwen-Omni-Realtime `function_call_arguments`) and
 * `ScreenCommands` execution / `computer.command.results` receipts.
 */
export class ScreenToolBridge {
  private batchSeq = 0;
  private closed = false;
  private hangingUp = false;
  private readonly waiters = new Map<string, PendingWaiter>();
  private readonly streamingArgBuffers = new Map<string, string>();
  private readonly previewBegunIds = new Set<string>();

  constructor(private readonly options: ScreenToolBridgeOptions) {}

  get coordinateSpace(): ScreenCoordinateSpace {
    return this.options.coordinateSpace ?? 'normalized_1000';
  }

  heldModifiersSnapshot(): HeldModifierWireName[] {
    return normalizeHeldModifierArray(this.options.commands.heldModifierSnapshot());
  }

  /**
   * Feeds an outbound event emitted by `ScreenCommands` (`sink.send(payload)`).
   * Correlates `computer.command.results` entries back to pending `executeToolCall`
   * callers with held modifiers and annotation fade/dismiss notices preserved.
   */
  ingestScreenCommandEvent(payload: Record<string, unknown>): void {
    if (payload.type !== 'computer.command.results' || !Array.isArray(payload.results)) {
      return;
    }
    const heldModifiers = normalizeHeldModifierArray(payload.held_modifiers);
    for (const rawResult of payload.results) {
      const res = asObject(rawResult);
      const id = typeof res?.command_id === 'string' ? res.command_id : '';
      if (!id) continue;
      const waiter = this.waiters.get(id);
      if (!waiter) continue;
      this.waiters.delete(id);
      const statusRaw = res?.status;
      const status: ScreenToolReceiptStatus =
        statusRaw === 'succeeded' || statusRaw === 'skipped' || statusRaw === 'failed'
          ? statusRaw
          : 'failed';
      const code = typeof res?.code === 'string' ? res.code : undefined;
      const rawOutput = res?.output;
      const annotationNotice =
        typeof rawOutput === 'string' && rawOutput.length > 0 ? rawOutput : undefined;
      const structuredOutput = asObject(rawOutput);
      waiter.resolve({
        callId: waiter.callId,
        name: waiter.name,
        commandType: waiter.commandType,
        status,
        ok: status === 'succeeded',
        retryable: false,
        ...(code ? { code } : {}),
        ...(annotationNotice ? { annotationNotice } : {}),
        ...(structuredOutput ? { output: structuredOutput } : {}),
        heldModifiers,
      });
    }
  }

  /**
   * Accumulates streaming JSON argument chunks (such as Qwen
   * `response.function_call_arguments.delta`) and renders live ink/label previews
   * whenever the partial buffer parses as a valid previewable annotation object.
   */
  appendStreamingArgumentsDelta(callId: string, name: string, deltaJson: string): boolean {
    if (this.closed || this.hangingUp || !callId || typeof deltaJson !== 'string') {
      return false;
    }
    const nextBuffer = (this.streamingArgBuffers.get(callId) ?? '') + deltaJson;
    if (nextBuffer.length > 131_072) {
      this.streamingArgBuffers.delete(callId);
      return false;
    }
    this.streamingArgBuffers.set(callId, nextBuffer);
    const parsed = parseToolArgs(nextBuffer);
    if (!parsed.ok) return false;
    return this.previewStreamingToolCall(callId, name, parsed.args);
  }

  /**
   * Dispatches a non-committing `begin` / `delta` update to `ScreenCommands`
   * for live `computer.ink` or `computer.label` previews prior to final `ready`.
   */
  previewStreamingToolCall(
    callId: string,
    name: string,
    partialArgs: Record<string, unknown>,
  ): boolean {
    if (this.closed || this.hangingUp || !callId) return false;
    const translated = translateScreenToolCallToCommand(
      { name, args: partialArgs },
      {
        coordinateSpace: this.coordinateSpace,
        frame: this.options.getFrameSize?.(),
      },
    );
    if (!translated.ok) return false;
    if (
      translated.commandType !== 'computer.ink'
      && translated.commandType !== 'computer.label'
    ) {
      return false;
    }
    const op = this.previewBegunIds.has(callId) ? 'delta' : 'begin';
    this.previewBegunIds.add(callId);
    this.options.commands.handle({
      type: 'computer.commands',
      batch_seq: ++this.batchSeq,
      updates: [
        {
          command_id: callId,
          op,
          command_type: translated.commandType,
          command: { type: translated.commandType, ...translated.command },
        },
      ],
    });
    return true;
  }

  /**
   * Executes a complete Function Calling tool invocation through `ScreenCommands`
   * and returns the structured receipt once execution or confirmation finishes.
   */
  async executeToolCall(call: ScreenToolCallInput): Promise<ScreenToolResultReceipt> {
    const callId =
      typeof call.id === 'string' && call.id.trim() ? call.id.trim() : randomUUID();
    const rawArgs =
      call.args !== undefined ? call.args : this.streamingArgBuffers.get(callId);
    this.streamingArgBuffers.delete(callId);
    const hadPreview = this.previewBegunIds.delete(callId);

    if (this.closed || this.hangingUp) {
      return {
        callId,
        name: call.name,
        commandType: 'unknown',
        status: 'skipped',
        ok: false,
        retryable: false,
        code: 'session_closed',
        heldModifiers: this.heldModifiersSnapshot(),
      };
    }

    const translated = translateScreenToolCallToCommand(
      { name: call.name, args: rawArgs },
      {
        coordinateSpace: this.coordinateSpace,
        frame: this.options.getFrameSize?.(),
      },
    );

    if (!translated.ok) {
      if (hadPreview) {
        this.options.commands.handle({
          type: 'computer.commands',
          batch_seq: ++this.batchSeq,
          updates: [{ command_id: callId, op: 'cancelled' }],
        });
      }
      return {
        callId,
        name: call.name,
        commandType: translated.commandType ?? 'unknown',
        status: 'failed',
        ok: false,
        retryable: false,
        code: translated.code,
        reason: translated.reason,
        heldModifiers: this.heldModifiersSnapshot(),
      };
    }

    if (translated.commandType === 'computer.hangup') {
      this.hangingUp = true;
    }

    return await new Promise<ScreenToolResultReceipt>(resolve => {
      this.waiters.set(callId, {
        callId,
        name: call.name,
        commandType: translated.commandType,
        resolve,
      });
      this.options.commands.handle({
        type: 'computer.commands',
        batch_seq: ++this.batchSeq,
        ...(call.submissionId ? { submission_id: call.submissionId } : {}),
        updates: [
          {
            command_id: callId,
            op: 'ready',
            command_type: translated.commandType,
            command: { type: translated.commandType, ...translated.command },
          },
        ],
      });
      // Guard against an externally closed `ScreenCommands` instance where
      // `handle()` becomes a no-op without emitting a receipt.
      if (this.closed && this.waiters.delete(callId)) {
        resolve({
          callId,
          name: call.name,
          commandType: translated.commandType,
          status: 'skipped',
          ok: false,
          retryable: false,
          code: 'session_closed',
          heldModifiers: this.heldModifiersSnapshot(),
        });
      }
    });
  }

  /**
   * Cancels in-flight or streaming tool calls (such as Gemini Live
   * `toolCallCancellation` or user speech barge-in) and resolves any awaiting
   * callers immediately.
   */
  cancelToolCalls(
    callIds: readonly string[],
    options?: { commandTypeHint?: string },
  ): void {
    if (!callIds.length) return;
    const updates: Row[] = [];
    for (const rawId of callIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id) continue;
      this.streamingArgBuffers.delete(id);
      this.previewBegunIds.delete(id);
      const waiter = this.waiters.get(id);
      const cmdType = waiter?.commandType ?? options?.commandTypeHint;
      updates.push({
        command_id: id,
        op: 'cancelled',
        ...(cmdType ? { command_type: cmdType } : {}),
      });
    }
    if (!this.closed && updates.length > 0) {
      this.options.commands.handle({
        type: 'computer.commands',
        batch_seq: ++this.batchSeq,
        updates,
      });
    }
    const heldModifiers = this.heldModifiersSnapshot();
    for (const rawId of callIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      const waiter = id ? this.waiters.get(id) : undefined;
      if (!waiter) continue;
      this.waiters.delete(id);
      waiter.resolve({
        callId: waiter.callId,
        name: waiter.name,
        commandType: waiter.commandType,
        status: 'skipped',
        ok: false,
        retryable: false,
        code: 'cancelled',
        heldModifiers,
      });
    }
  }

  noteHangup(): void {
    this.hangingUp = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.streamingArgBuffers.clear();
    this.previewBegunIds.clear();
    const heldModifiers = this.heldModifiersSnapshot();
    for (const waiter of this.waiters.values()) {
      waiter.resolve({
        callId: waiter.callId,
        name: waiter.name,
        commandType: waiter.commandType,
        status: 'skipped',
        ok: false,
        retryable: false,
        code: 'session_closed',
        heldModifiers,
      });
    }
    this.waiters.clear();
  }
}

export interface BridgedScreenCommandsSink extends Omit<ScreenCommandSink, 'send'> {
  send?: (payload: Row) => void;
}

export function createScreenCommandsWithToolBridge(
  sink: BridgedScreenCommandsSink,
  options?: {
    coordinateSpace?: ScreenCoordinateSpace;
    getFrameSize?: () => ScreenFrameDimensions | undefined;
  },
): {
  commands: ScreenCommands;
  bridge: ScreenToolBridge;
} {
  let bridgeRef: ScreenToolBridge | undefined;
  const commands = new ScreenCommands({
    ...sink,
    send: payload => {
      bridgeRef?.ingestScreenCommandEvent(payload);
      sink.send?.(payload);
    },
    hangup: () => {
      bridgeRef?.noteHangup();
      sink.hangup();
    },
  });
  const bridge = new ScreenToolBridge({
    commands,
    coordinateSpace: options?.coordinateSpace,
    getFrameSize: options?.getFrameSize,
  });
  bridgeRef = bridge;
  return { commands, bridge };
}
