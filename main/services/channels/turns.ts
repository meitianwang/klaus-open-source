import { IpcHandlerError } from '../../ipc/registry';
import type { Json } from '../../ipc/contract';
import type { SessionService } from '../../sessions/service';
import { SerialMutations, object, string, type JsonObject } from '../service-types';
import { truncateByGraphemes } from '../../../shared/grapheme-truncate';
import { channelDefinition } from './types';
import type { ChannelTurnInput } from './service';

type Sessions = Pick<SessionService, 'channelThread' | 'newSession' | 'setArchived' | 'sendAndWait'>
  & Partial<Pick<SessionService, 'canStartHostedTurn'>>;
export interface ChannelBotRouting {
  id: string;
  name: string;
  tone: string;
  glyph: string;
  paused: boolean;
  botDir: string;
}
export interface ChannelTurnsDeps {
  sessions: Sessions;
  changed?(row: JsonObject): void;
  resolveBot?(channelId: string): ChannelBotRouting | null;
  ensureBotHomeSession?(botId: string): Promise<string>;
  onBotSessionBound?(sessionId: string, botId: string): void;
  onBotSessionUnbound?(sessionId: string): void;
  onTurnSettled?(listener: () => void): () => void;
  pausedReply?(botName: string): string;
}

function isDirectChannelContext(context: JsonObject): boolean {
  const chatType = string(context.chatType);
  return chatType === 'direct' || chatType === 'private';
}

function channelDisplayMetadata(
  channelId: string,
  channelName: string,
  input: ChannelTurnInput,
  isDirect: boolean,
): JsonObject {
  const senderLabel = string(input.channelContext.senderLabel).trim();
  const targetId = string(input.channelContext.targetId).trim();
  return {
    origin: 'channel',
    channelId,
    channelName,
    chatType: isDirect ? 'direct' : 'group',
    displayText: input.text,
    ...(senderLabel && senderLabel !== targetId ? { senderLabel } : {}),
  };
}

const RECENT_CHANNEL_TURN_GRACE_MS = 15_000;

/** Maps an external conversation to an engine-owned, portable thread identity. */
export class ChannelTurns {
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Promise<{ reply: string | null }>>();
  private readonly targetQueues = new Map<string, { queue: SerialMutations; refs: number }>();
  private readonly contexts = new Map<string, JsonObject>();
  private readonly dedicatedSessions = new Set<string>();
  private readonly recentTurnEndedAt = new Map<string, number>();
  private closing?: Promise<void>;
  constructor(private readonly deps: ChannelTurnsDeps) {}
  contextFor(id: string): JsonObject | undefined { const context = this.contexts.get(id); return context ? { ...context } : undefined; }
  isChannelTurn(id: string, now = Date.now()): boolean {
    if (!id) return false;
    if (this.contexts.has(id) || this.dedicatedSessions.has(id)) return true;
    const endedAt = this.recentTurnEndedAt.get(id);
    if (endedAt !== undefined) {
      if (now - endedAt < RECENT_CHANNEL_TURN_GRACE_MS) return true;
      this.recentTurnEndedAt.delete(id);
    }
    return false;
  }
  noteDirectTurnStarted(id: string): void {
    if (!id || this.contexts.has(id)) return;
    this.recentTurnEndedAt.delete(id);
  }

  private waitForSessionIdle(id: string, signal: AbortSignal): Promise<void> {
    const canStart = this.deps.sessions.canStartHostedTurn;
    if (!canStart) return Promise.resolve();
    const idle = (): boolean => !this.contexts.has(id) && canStart.call(this.deps.sessions, id);
    signal.throwIfAborted();
    if (idle()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        unsubscribe?.();
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const check = (): void => {
        try {
          signal.throwIfAborted();
          if (idle()) finish();
        } catch (error) {
          finish(error);
        }
      };
      const onAbort = (): void => finish(signal.reason ?? new IpcHandlerError('ABORTED', 'The messaging turn was cancelled'));
      const timer = setInterval(check, 250);
      timer.unref?.();
      unsubscribe = this.deps.onTurnSettled?.(check);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private runOnTargetSession(
    id: string,
    context: JsonObject,
    payload: Record<string, Json>,
    signal: AbortSignal,
    serializeTarget: boolean,
  ): Promise<{ reply: string | null }> {
    const execute = async (): Promise<{ reply: string | null }> => {
      signal.throwIfAborted();
      if (serializeTarget) await this.waitForSessionIdle(id, signal);
      if (this.contexts.has(id)) throw new IpcHandlerError('TURN_IN_PROGRESS', 'Another messaging source is using this conversation');
      this.contexts.set(id, context);
      try {
        return await this.deps.sessions.sendAndWait(id, payload, signal);
      } finally {
        if (this.contexts.get(id) === context) {
          this.contexts.delete(id);
          this.recentTurnEndedAt.set(id, Date.now());
          if (this.recentTurnEndedAt.size > 256) {
            this.recentTurnEndedAt.delete(this.recentTurnEndedAt.keys().next().value!);
          }
        }
      }
    };
    if (!serializeTarget) return execute();
    let slot = this.targetQueues.get(id);
    if (!slot) {
      slot = { queue: new SerialMutations(), refs: 0 };
      this.targetQueues.set(id, slot);
    }
    slot.refs += 1;
    const owned = slot;
    return owned.queue.run(execute).finally(() => {
      owned.refs -= 1;
      if (owned.refs === 0 && this.targetQueues.get(id) === owned) this.targetQueues.delete(id);
    });
  }

  run(input: ChannelTurnInput, signal: AbortSignal): Promise<{ reply: string | null }> {
    const source = string(input.channelContext.channelId), definition = channelDefinition(source);
    if (!definition || !input.sessionKey.startsWith(source + ':') || input.sessionKey.length > 2048) return Promise.reject(new IpcHandlerError('BAD_REQUEST', 'Invalid messaging conversation identity'));
    if (this.controller.signal.aborted || signal.aborted) return Promise.reject(new IpcHandlerError('ABORTED', 'The messaging channel is closing'));
    const ownerBot = this.deps.resolveBot?.(source) ?? null;
    if (ownerBot?.paused) {
      return Promise.resolve({
        reply: this.deps.pausedReply?.(ownerBot.name) ?? `[${ownerBot.name}] Automatic responses are currently paused.`,
      });
    }
    if (this.pending.has(input.sessionKey)) return Promise.reject(new IpcHandlerError('TURN_IN_PROGRESS', 'A messaging turn already owns this conversation'));
    if (this.pending.size >= 64) return Promise.reject(new IpcHandlerError('TOO_MANY_REQUESTS', 'Too many messaging conversations are active'));
    const combined = AbortSignal.any([this.controller.signal, signal]);
    const isDirect = isDirectChannelContext(input.channelContext);
    const effectiveSessionKey = ownerBot ? `${input.sessionKey}#bot:${ownerBot.id}` : input.sessionKey;
    const displayMetadata = channelDisplayMetadata(source, definition.name, input, isDirect);
    const task = Promise.resolve().then(async () => {
      // Direct messages on a Bot-bound channel enter the responder Bot's home
      // conversation directly so desktop and mobile share one continuous chat.
      if (ownerBot && isDirect && this.deps.ensureBotHomeSession) {
        const id = string(await this.deps.ensureBotHomeSession(ownerBot.id));
        combined.throwIfAborted();
        if (!id) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The responder Bot did not return a home conversation identity');
        this.deps.onBotSessionBound?.(id, ownerBot.id);
        const context: JsonObject = { ...input.channelContext, sourceSessionKey: effectiveSessionKey, botId: ownerBot.id };
        const payload: Record<string, Json> = {
          text: input.text,
          ...(input.media === undefined ? {} : { media: input.media as Json }),
          preserveTitle: true,
          displayMetadata,
        };
        return this.runOnTargetSession(id, context, payload, combined, true);
      }

      let row = await this.deps.sessions.channelThread(effectiveSessionKey);
      combined.throwIfAborted();
      if (!row) {
        const context = input.channelContext;
        const binding = { sourceSessionKey: effectiveSessionKey, channelId: source, accountId: 'default', targetId: string(context.targetId), chatType: string(context.chatType),
          ...(typeof context.threadId === 'string' ? { threadId: context.threadId } : {}),
          ...(ownerBot ? { botId: ownerBot.id } : {}) };
        row = object(await this.deps.sessions.newSession({
          ...(ownerBot ? { localWorkdir: ownerBot.botDir, orchestrationModeOverride: false, ultraModeOverride: false } : {}),
          title: truncateByGraphemes(`${definition.name} · ${string(context.senderLabel) || string(context.targetId)}`, 300),
          hostMetadata: {
            threadSource: 'channel',
            channel: binding,
            ...(ownerBot ? {
              initiatedByBotId: ownerBot.id,
              initiatedByBotName: ownerBot.name,
              initiatedByBotTone: ownerBot.tone,
              initiatedByBotGlyph: ownerBot.glyph,
              botCoordinatorId: ownerBot.id,
            } : {}),
          },
          ...(ownerBot ? {
            beforeInit: rendererId => {
              this.deps.onBotSessionBound?.(rendererId, ownerBot.id);
              return () => {
                this.deps.onBotSessionUnbound?.(rendererId);
              };
            },
          } : {}),
        }));
        combined.throwIfAborted();
        this.deps.changed?.(row);
      } else if (row.archived === true) {
        const restored = object(await this.deps.sessions.setArchived(string(row.id), false));
        if (restored.ok !== true) throw new Error('The archived messaging conversation could not be restored');
        combined.throwIfAborted(); this.deps.changed?.(row);
      }
      const id = string(row.id);
      if (!id) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine did not return a messaging conversation identity');
      this.dedicatedSessions.add(id);
      if (this.dedicatedSessions.size > 1024) {
        this.dedicatedSessions.delete(this.dedicatedSessions.values().next().value!);
      }
      if (ownerBot) this.deps.onBotSessionBound?.(id, ownerBot.id);
      const context: JsonObject = { ...input.channelContext, sourceSessionKey: effectiveSessionKey, ...(ownerBot ? { botId: ownerBot.id } : {}) };
      const payload: Record<string, Json> = {
        text: input.text,
        ...(input.media === undefined ? {} : { media: input.media as Json }),
        displayMetadata,
      };
      return this.runOnTargetSession(id, context, payload, combined, false);
    });
    this.pending.set(input.sessionKey, task);
    void task.finally(() => { if (this.pending.get(input.sessionKey) === task) this.pending.delete(input.sessionKey); }).catch(() => {});
    return task;
  }
  close(): Promise<void> {
    this.controller.abort(new Error('The application is shutting down'));
    return this.closing ??= Promise.allSettled([...this.pending.values()]).then(() => {});
  }
}
