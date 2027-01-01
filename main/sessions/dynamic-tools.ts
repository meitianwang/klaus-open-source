import type { ClientEvent } from '../engine/protocol';
import type { Json } from '../ipc/contract';
import { object, string, errorMessage, type JsonObject } from '../services/service-types';
import { toolText } from '../services/cron-tools';

type Handler = (args: Json, sessionId: string, signal: AbortSignal, callId: string, turnId: string) => Json | Promise<Json>;
export interface DynamicToolNamespace {
  readonly name: string;
  readonly description: string;
}
export interface DynamicToolOptions {
  timeoutMs?: number;
  abortGraceMs?: number;
  namespace?: DynamicToolNamespace;
  deferLoading?: boolean;
}

export const DEFAULT_DYNAMIC_TOOL_TIMEOUT_MS = 120_000;

export type DynamicToolAbortKind = 'cancelled' | 'timeout';
export type DynamicToolAbortSource =
  | 'parent_signal'
  | 'turn_ended'
  | 'stream_closed'
  | 'host_closing'
  | 'timeout';

export interface DynamicToolAbortInfo {
  readonly kind: DynamicToolAbortKind;
  readonly source: DynamicToolAbortSource;
  readonly toolName?: string;
  readonly timeoutMs?: number;
}

export class DynamicToolAbortError extends Error {
  override readonly name = 'AbortError';
  readonly kind: DynamicToolAbortKind;
  readonly source: DynamicToolAbortSource;
  readonly toolName?: string;
  readonly timeoutMs?: number;

  constructor(message: string, info: DynamicToolAbortInfo) {
    super(message);
    this.kind = info.kind;
    this.source = info.source;
    this.toolName = info.toolName;
    this.timeoutMs = info.timeoutMs;
  }
}

export function formatDynamicToolTimeoutThreshold(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`;
}

export function inspectDynamicToolAbort(signal: AbortSignal): DynamicToolAbortInfo | null {
  if (!signal.aborted) return null;
  const reason = signal.reason;
  if (reason instanceof DynamicToolAbortError) {
    return {
      kind: reason.kind,
      source: reason.source,
      ...(reason.toolName ? { toolName: reason.toolName } : {}),
      ...(reason.timeoutMs !== undefined ? { timeoutMs: reason.timeoutMs } : {}),
    };
  }
  const rec = object(reason);
  if (rec.kind === 'timeout' || (reason instanceof Error && reason.name === 'TimeoutError')) {
    const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs)
      ? rec.timeoutMs
      : undefined;
    return {
      kind: 'timeout',
      source: 'timeout',
      ...(typeof rec.toolName === 'string' && rec.toolName ? { toolName: rec.toolName } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  const rawSource = rec.source;
  const source: DynamicToolAbortSource =
    rawSource === 'turn_ended' || rawSource === 'stream_closed' || rawSource === 'host_closing' || rawSource === 'parent_signal'
      ? rawSource
      : 'parent_signal';
  return {
    kind: 'cancelled',
    source,
    ...(typeof rec.toolName === 'string' && rec.toolName ? { toolName: rec.toolName } : {}),
  };
}

export function attachDynamicToolAbortReason(response: Json, info: DynamicToolAbortInfo): JsonObject {
  const base = object(response);
  return {
    ...base,
    abortReason: {
      kind: info.kind,
      source: info.source,
      ...(info.toolName ? { toolName: info.toolName } : {}),
      ...(info.timeoutMs !== undefined ? { timeoutMs: info.timeoutMs } : {}),
    },
  };
}

function parentSignalAbortError(parentSignal: AbortSignal, toolName?: string): DynamicToolAbortError {
  const reason = parentSignal.reason;
  if (reason instanceof DynamicToolAbortError) return reason;
  const rec = object(reason);
  if (rec.kind === 'timeout' || (reason instanceof Error && reason.name === 'TimeoutError')) {
    const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs)
      ? rec.timeoutMs
      : undefined;
    return new DynamicToolAbortError(
      errorMessage(reason) || 'The host tool timed out.',
      {
        kind: 'timeout',
        source: 'timeout',
        ...(toolName ? { toolName } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    );
  }
  return new DynamicToolAbortError(
    'The host tool was cancelled by the caller.',
    {
      kind: 'cancelled',
      source: 'parent_signal',
      ...(toolName ? { toolName } : {}),
    },
  );
}

export const HOST_DEFERRED_TOOL_NAMESPACES = {
  threads: {
    name: 'threads',
    description: 'Inspect, create, fork, message, wait on, pin, rename, and archive conversations across local and remote hosts.',
  },
  media: {
    name: 'media',
    description: 'Generate or edit images, videos, spoken audio, and music with the configured multimodal backends.',
  },
  cron: {
    name: 'cron',
    description: 'Create, list, and cancel persistent local scheduled tasks, reminders, and recurring automations.',
  },
  visuals: {
    name: 'visuals',
    description: 'Validate and manage Canvas (.canvas.tsx) documents and render interactive HTML widgets in the conversation.',
  },
} as const satisfies Record<string, DynamicToolNamespace>;

const NAMESPACE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const NAMESPACE_DESCRIPTION_MAX_UNITS = 1024;
const RESERVED_DYNAMIC_TOOL_NAMESPACES: ReadonlySet<string> = new Set([
  'api_tool', 'browser', 'computer', 'container', 'file_search', 'functions',
  'image_gen', 'mcp', 'multi_tool_use', 'python', 'python_user_visible',
  'submodel_delegator', 'terminal', 'tool_search', 'web',
]);

export function dynamicToolFunctionNames(definitions: readonly Json[]): Set<string> {
  const names = new Set<string>();
  for (const entry of definitions) {
    const row = object(entry);
    if (string(row.type) === 'namespace' && Array.isArray(row.tools)) {
      for (const nested of row.tools) {
        const nestedName = string(object(nested).name);
        if (nestedName) names.add(nestedName);
      }
      continue;
    }
    const name = string(row.name);
    if (name) names.add(name);
  }
  return names;
}

interface Pending {
  controller: AbortController;
  work: Promise<void>;
  sessionId: string;
  turnId: string;
  toolName: string;
  retired: boolean;
}

/** Every dynamic call receives one bounded outcome, including failures and cancellation. */
export class DynamicTools {
  private readonly tools = new Map<string, { spec: Json; handler: Handler; options: DynamicToolOptions }>();
  private readonly namespaces = new Map<string, DynamicToolNamespace>();
  private readonly pending = new Map<string, Pending>();
  private readonly completed = new Set<string>();
  private closed = false;
  private generation?: number;
  private revision = 0;
  private closePromise?: Promise<void>;
  constructor(private readonly deps: {
    request(method: string, params: JsonObject): Promise<unknown>;
    knownSession(engineId: string): boolean;
    reportOnly?(engineId: string, turnId: string): boolean;
    log(message: string): void;
  }) {}
  register(spec: Json, handler: Handler, options: DynamicToolOptions = {}): void {
    const name = string(object(spec).name);
    if (!name || this.tools.has(name)) throw new Error(`Invalid or duplicate dynamic tool: ${name}`);
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 4_200_000)) throw new Error('Invalid dynamic tool timeout');
    if (options.abortGraceMs !== undefined && (!Number.isSafeInteger(options.abortGraceMs) || options.abortGraceMs < 0 || options.abortGraceMs > 30_000)) throw new Error('Invalid dynamic tool abort grace');
    if (options.deferLoading && !options.namespace) throw new Error(`Deferred dynamic tool requires a namespace: ${name}`);
    if (options.namespace) {
      const nsName = options.namespace.name;
      const nsDesc = options.namespace.description;
      if (!NAMESPACE_NAME_PATTERN.test(nsName) || RESERVED_DYNAMIC_TOOL_NAMESPACES.has(nsName) || nsName.startsWith('mcp__')) {
        throw new Error(`Invalid or reserved dynamic tool namespace: ${nsName}`);
      }
      if (!nsDesc.trim() || nsDesc.length > NAMESPACE_DESCRIPTION_MAX_UNITS) {
        throw new Error(`Invalid dynamic tool namespace description: ${nsName}`);
      }
      const existingNs = this.namespaces.get(nsName);
      if (existingNs && existingNs.description !== nsDesc) {
        throw new Error(`Conflicting description for dynamic tool namespace: ${nsName}`);
      }
      this.namespaces.set(nsName, options.namespace);
    }
    this.tools.set(name, { spec, handler, options });
  }
  definitions(): Json[] { return [...this.tools.values()].map(tool => tool.spec); }
  packDefinitions(definitions: readonly Json[], packOptions?: { directNamespaces?: Iterable<string> }): Json[] {
    const directSet = new Set(packOptions?.directNamespaces ?? []);
    const output: Json[] = [];
    const groupedTools = new Map<string, Json[]>();
    for (const entry of definitions) {
      const row = object(entry);
      if (string(row.type) === 'namespace') {
        output.push(entry);
        continue;
      }
      const name = string(row.name);
      const registered = name ? this.tools.get(name) : undefined;
      const ns = registered?.options.namespace;
      if (!ns || directSet.has(ns.name)) {
        output.push(entry);
        continue;
      }
      let bucket = groupedTools.get(ns.name);
      if (!bucket) {
        bucket = [];
        groupedTools.set(ns.name, bucket);
        output.push({
          type: 'namespace',
          name: ns.name,
          description: ns.description,
          tools: bucket,
        });
      }
      bucket.push({
        ...row,
        type: typeof row.type === 'string' && row.type ? row.type : 'function',
        ...(registered.options.deferLoading ? { deferLoading: true } : {}),
      });
    }
    return output;
  }
  receive(event: ClientEvent, generation = 0, parentSignal?: AbortSignal): void {
    if (this.closed) return;
    if (this.generation !== generation) { this.invalidate(); this.generation = generation; }
    if (event.type === 'streamClosed') {
      this.invalidate();
      return;
    }
    if (event.type === 'turnCompleted' || event.type === 'threadDeleted' || event.type === 'productEvent' && event.method === 'turn/failed') {
      const params = object(event.params), sessionId = string(params.sessionId), turnId = string(params.turnId ?? params.submissionId);
      for (const pending of this.pending.values()) {
        if (pending.sessionId !== sessionId || event.type !== 'threadDeleted' && (!turnId || pending.turnId !== turnId)) continue;
        pending.retired = true;
        if (!pending.controller.signal.aborted) {
          pending.controller.abort(new DynamicToolAbortError(
            'The host tool was cancelled because the turn ended.',
            { kind: 'cancelled', source: 'turn_ended', toolName: pending.toolName },
          ));
        }
      }
      return;
    }
    if (!['rawSessionEvent', 'sessionEvent', 'engineEvent'].includes(event.type) || !('params' in event)) return;
    const params = object(event.params), envelope = object(params.event ?? params), call = object(envelope.dynamicToolCall);
    const callId = string(call.callId), sessionId = string(params.sessionId);
    if (!callId || !sessionId || !this.deps.knownSession(sessionId)) return;
    const turnId = string(call.turnId ?? envelope.submissionId);
    const revision = this.revision, key = `${revision}\0${sessionId}\0${turnId}\0${callId}`;
    if (this.pending.has(key) || this.completed.has(key)) return;
    const rawName = string(call.tool), callNamespace = string(call.namespace);
    const toolName = callNamespace && rawName.startsWith(`${callNamespace}__`)
      ? rawName.slice(callNamespace.length + 2)
      : rawName;
    const controller = new AbortController();
    const pending: Pending = { controller, work: Promise.resolve(), sessionId, turnId, toolName, retired: false };
    const work = this.execute(call, sessionId, controller, revision, pending, parentSignal).finally(() => {
      this.pending.delete(key);
      if (revision === this.revision) this.completed.add(key);
      if (this.completed.size > 4096) this.completed.delete(this.completed.values().next().value!);
    });
    pending.work = work; this.pending.set(key, pending);
    void work.catch(error => this.deps.log(`dynamic call ${callId}: ${errorMessage(error)}`));
  }
  private invalidate(): void {
    this.revision++;
    for (const entry of this.pending.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new DynamicToolAbortError(
          'The host tool was cancelled because the session stream closed.',
          { kind: 'cancelled', source: 'stream_closed', toolName: entry.toolName },
        ));
      }
    }
    this.completed.clear();
  }
  private async execute(
    call: JsonObject,
    sessionId: string,
    controller: AbortController,
    revision: number,
    pending: Pending,
    parentSignal?: AbortSignal,
  ): Promise<void> {
    const rawName = string(call.tool), callNamespace = string(call.namespace);
    const shortName = callNamespace && rawName.startsWith(`${callNamespace}__`)
      ? rawName.slice(callNamespace.length + 2)
      : rawName;
    const displayToolName = shortName || rawName || 'unknown';
    const tool = this.tools.get(rawName) ?? this.tools.get(shortName);
    let response: Json, handlerWork: Promise<Json> | undefined;
    if (this.closed || this.pending.size >= 64) response = toolText('The host cannot accept more dynamic calls.', false);
    else if (this.deps.reportOnly?.(sessionId, pending.turnId)) response = toolText('Scheduled reports cannot call tools.', false);
    else if (callNamespace && (!tool || tool.options.namespace?.name !== callNamespace)) response = toolText('This dynamic tool namespace is unsupported.', false);
    else if (!tool) response = toolText(`Unknown host tool: ${rawName}`, false);
    else {
      const timeoutMs = tool.options.timeoutMs ?? DEFAULT_DYNAMIC_TOOL_TIMEOUT_MS;
      const abortGraceMs = tool.options.abortGraceMs ?? 0;
      const buildFallbackAbortResponse = (beforeStart = false): JsonObject => {
        const info = inspectDynamicToolAbort(controller.signal) ?? {
          kind: 'cancelled' as const,
          source: 'parent_signal' as const,
          toolName: displayToolName,
        };
        if (info.kind === 'timeout') {
          const effectiveTimeoutMs = info.timeoutMs ?? timeoutMs;
          const threshold = formatDynamicToolTimeoutThreshold(effectiveTimeoutMs);
          const text = beforeStart
            ? `The host tool "${displayToolName}" timed out after ${threshold} (${effectiveTimeoutMs}ms) before it started.`
            : `The host tool "${displayToolName}" timed out after ${threshold} (${effectiveTimeoutMs}ms).`;
          return attachDynamicToolAbortReason(toolText(text, false), {
            ...info,
            toolName: info.toolName ?? displayToolName,
            timeoutMs: effectiveTimeoutMs,
          });
        }
        return attachDynamicToolAbortReason(
          toolText(beforeStart ? 'The host tool was cancelled before it started.' : 'The host tool was cancelled.', false),
          { ...info, toolName: info.toolName ?? displayToolName },
        );
      };

      const onParentAbort = (): void => {
        if (!controller.signal.aborted && parentSignal) {
          controller.abort(parentSignalAbortError(parentSignal, displayToolName));
        }
      };
      if (parentSignal) {
        if (parentSignal.aborted) onParentAbort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }

      let cancel!: () => void;
      let graceTimer: NodeJS.Timeout | undefined;
      const aborted = new Promise<Json>(resolve => {
        cancel = () => {
          if (abortGraceMs <= 0) {
            resolve(buildFallbackAbortResponse(false));
            return;
          }
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            resolve(buildFallbackAbortResponse(false));
          }, abortGraceMs);
        };
      });
      if (controller.signal.aborted) {
        // Already aborted before launching: skip grace wait and resolve immediately inside handlerWork below.
      } else {
        controller.signal.addEventListener('abort', cancel, { once: true });
      }
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          const threshold = formatDynamicToolTimeoutThreshold(timeoutMs);
          controller.abort(new DynamicToolAbortError(
            `The host tool "${displayToolName}" timed out after ${threshold} (${timeoutMs}ms).`,
            { kind: 'timeout', source: 'timeout', toolName: displayToolName, timeoutMs },
          ));
        }
      }, timeoutMs);
      try {
        handlerWork = Promise.resolve().then(() => {
          if (controller.signal.aborted) return buildFallbackAbortResponse(true);
          return tool.handler(call.arguments ?? {}, sessionId, controller.signal, string(call.callId), pending.turnId);
        });
        response = await Promise.race([handlerWork, aborted]);
        if (controller.signal.aborted) {
          const info = inspectDynamicToolAbort(controller.signal);
          const asObject = object(response);
          if (info && asObject.success === false && asObject.abortReason === undefined) {
            response = attachDynamicToolAbortReason(response, {
              ...info,
              toolName: info.toolName ?? displayToolName,
            });
          }
        }
      }
      catch (error) {
        const rawResponse = toolText(errorMessage(error), false);
        const info = controller.signal.aborted ? inspectDynamicToolAbort(controller.signal) : null;
        response = info
          ? attachDynamicToolAbortReason(rawResponse, { ...info, toolName: info.toolName ?? displayToolName })
          : rawResponse;
      }
      finally {
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        controller.signal.removeEventListener('abort', cancel);
        parentSignal?.removeEventListener('abort', onParentAbort);
      }
    }
    try {
      if (!pending.retired && revision === this.revision && this.deps.knownSession(sessionId)) {
        await this.deps.request('session/resolveDynamicToolCall', { sessionId, callId: string(call.callId), response });
      }
    } finally {
      // An early cancellation outcome does not prove that the underlying work
      // stopped. Retain ownership until its actual cleanup has finished.
      await handlerWork?.catch(() => undefined);
    }
  }
  close(deadlineMs = 15_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const pending = [...this.pending.values()];
    for (const entry of pending) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new DynamicToolAbortError(
          'The host tool was cancelled because the host is closing.',
          { kind: 'cancelled', source: 'host_closing', toolName: entry.toolName },
        ));
      }
    }
    this.closePromise = (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const outcomes = await Promise.race([
          Promise.allSettled(pending.map(entry => entry.work)),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Host tools did not drain before the shutdown deadline: ${this.pending.size} pending`)), deadlineMs); }),
        ]);
        const errors = outcomes.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Host tool outcomes did not finish closing');
      } finally { if (timer) clearTimeout(timer); }
    })();
    return this.closePromise;
  }
}
