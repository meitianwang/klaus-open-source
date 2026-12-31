import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { presetRuntimePolicy, type RuntimePolicy } from '../../contracts/runtime-settings';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { toolText } from './cron-tools';
import { errorMessage, object, string, type JsonObject } from './service-types';
import {
  BOT_SUGGESTION_LIMITS,
  computeDueLookAroundSlot,
  computeNextLookAroundSlot,
  suggestionDedupeKey,
  type BotDetail,
  type BotItem,
  type BotLookAroundTrigger,
  type BotManualLookOutcome,
  type BotSuggestion,
  type BotUpNextSnapshot,
} from '../../shared/bots';

const LOOK_STORE_FILENAME = 'bot-look-around.json';
const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_EXPIRY_MS = 3 * DAY_MS;
const DISMISSAL_RETENTION_MS = 30 * DAY_MS;
const STARTED_RECALL_MS = 14 * DAY_MS;
const MAX_STORED_SUGGESTIONS = 160;
const MAX_STORED_RUNS = 40;
const LOOK_RUN_TIMEOUT_MS = 10 * 60 * 1000;
const TICK_INTERVAL_MS = 30 * 1000;
const MAX_CONSECUTIVE_AUTO_FAILURES = 3;

const SECRET_LIKE_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,}/;

export const BOT_SUGGEST_NEXT_STEP_TOOL_SPEC: JsonObject = {
  type: 'function',
  name: 'bot_suggest_next_step',
  readOnly: true,
  description: 'Propose one concrete, high-value next step discovered during a background daytime look-around run. Only call this when there is a specific, actionable item worth the owner\'s attention; otherwise finish silently without calling this tool.',
  inputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        minLength: 1,
        maxLength: BOT_SUGGESTION_LIMITS.title,
        description: 'Short, scannable action title (under 80 characters).',
      },
      why: {
        type: 'string',
        minLength: 1,
        maxLength: BOT_SUGGESTION_LIMITS.why,
        description: 'One-sentence factual reason why this matters right now.',
      },
      ask: {
        type: 'string',
        minLength: 1,
        maxLength: BOT_SUGGESTION_LIMITS.ask,
        description: 'Ready-to-send first-person instruction from the owner to this Bot when they click Start.',
      },
      link: {
        type: 'string',
        maxLength: BOT_SUGGESTION_LIMITS.link,
        description: 'Optional HTTP(S) URL associated with this item.',
      },
    },
    required: ['title', 'why', 'ask'],
    additionalProperties: false,
  },
};

interface StoredLookRun {
  sessionId: string;
  startedAt: number;
  endedAt?: number;
  status?: 'done' | 'stopped' | 'failed';
  addedCount?: number;
  error?: string | null;
  trigger: BotLookAroundTrigger;
}

interface StoredSuggestionEntry extends BotSuggestion {
  runSessionId: string;
  key: string;
}

interface DismissalEntry {
  key: string;
  title: string;
  at: number;
}

interface StoredBotLookRecord {
  armedAt?: number;
  seenAt: number;
  consecutiveFailures: number;
  runs: StoredLookRun[];
  suggestions: StoredSuggestionEntry[];
  dismissals: DismissalEntry[];
}

interface PersistedLookStore {
  version: 1;
  bots: Record<string, StoredBotLookRecord>;
}

interface ActiveLookRun {
  botId: string;
  sessionId: string;
  startedAt: number;
  trigger: 'scheduled' | 'manual';
  bound: boolean;
  settled: boolean;
  cancelled: boolean;
  candidates: StoredSuggestionEntry[];
  candidateKeys: Set<string>;
  timer?: NodeJS.Timeout;
  resolveDone: (outcome: { status: 'done' | 'stopped' | 'failed'; error: string | null }) => void;
  done: Promise<{ status: 'done' | 'stopped' | 'failed'; error: string | null }>;
}

export interface BotLookAroundDeps {
  configRoot: string;
  listBots(): BotDetail[];
  getBot(botId: string): BotDetail | null;
  listBotItems(botId: string): BotItem[];
  readBotMemoryMarkdown(bot: BotDetail): string;
  autoDisableBotLookAround(botId: string, reason: string): Promise<void> | void;
  ensureBotHomeSession(botId: string): Promise<{ bot: BotDetail; sessionId: string }>;
  newSession(options: {
    title: string;
    localWorkdir: string;
    runtimePolicyOverride: RuntimePolicy;
    modelOverride?: string;
    inheritModelFromSessionId?: string;
    thinkingOverride?: string;
    preserveThinkingDefault?: boolean;
    orchestrationModeOverride?: boolean;
    ultraModeOverride?: boolean;
    hostMetadata: JsonObject;
    beforeInit?: (rendererId: string) => (() => void) | void;
  }): Promise<Json>;
  send(sessionId: string, prompt: string, displayMetadata?: JsonObject): Promise<unknown>;
  interrupt(sessionId: string): Promise<unknown>;
  retireSession?(sessionId: string): Promise<unknown>;
  sendToHomeSession(sessionId: string, text: string, displayMetadata?: JsonObject): Promise<{ queued?: boolean } | unknown>;
  listProjectsSummary?(): Promise<string> | string;
  isChineseLocale(): boolean;
  emitChanged(): void;
  log?(message: string): void;
  now?: () => number;
}

function atomicWriteUtf8(filePath: string, content: string): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function emptyBotLookRecord(): StoredBotLookRecord {
  return {
    seenAt: 0,
    consecutiveFailures: 0,
    runs: [],
    suggestions: [],
    dismissals: [],
  };
}

export class BotLookAroundService {
  private readonly now: () => number;
  private readonly runningByBot = new Map<string, ActiveLookRun>();
  private readonly runningBySession = new Map<string, ActiveLookRun>();
  private readonly knownSessionIds = new Set<string>();
  private storeCache: PersistedLookStore | null = null;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly deps: BotLookAroundDeps) {
    this.now = deps.now ?? Date.now;
  }

  private storePath(): string {
    return join(this.deps.configRoot, LOOK_STORE_FILENAME);
  }

  private readStore(): PersistedLookStore {
    if (this.storeCache) return this.storeCache;
    const path = this.storePath();
    if (!existsSync(path)) {
      this.storeCache = { version: 1, bots: {} };
      return this.storeCache;
    }
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const rawBots = object(raw.bots) ?? {};
      const bots: Record<string, StoredBotLookRecord> = {};
      for (const [botId, entry] of Object.entries(rawBots)) {
        const rec = object(entry);
        if (!rec) continue;
        const runs: StoredLookRun[] = Array.isArray(rec.runs)
          ? rec.runs.flatMap(item => {
              const r = object(item);
              const sid = string(r?.sessionId);
              const startedAt = Number(r?.startedAt ?? 0);
              if (!sid || !Number.isFinite(startedAt) || startedAt <= 0) return [];
              this.knownSessionIds.add(sid);
              const rawStatus = r?.status;
              const status: StoredLookRun['status'] =
                rawStatus === 'done' || rawStatus === 'stopped' || rawStatus === 'failed'
                  ? rawStatus
                  : undefined;
              const addedCount =
                typeof r?.addedCount === 'number' && Number.isFinite(r.addedCount) && r.addedCount >= 0
                  ? Math.floor(r.addedCount)
                  : undefined;
              return [{
                sessionId: sid,
                startedAt,
                ...(typeof r?.endedAt === 'number' && Number.isFinite(r.endedAt) ? { endedAt: r.endedAt } : {}),
                ...(status ? { status } : {}),
                ...(addedCount !== undefined ? { addedCount } : {}),
                ...(typeof r?.error === 'string' && r.error ? { error: r.error } : {}),
                trigger: r?.trigger === 'manual' ? 'manual' as const : 'scheduled' as const,
              }];
            }).slice(-MAX_STORED_RUNS)
          : [];
        const suggestions: StoredSuggestionEntry[] = Array.isArray(rec.suggestions)
          ? rec.suggestions.flatMap(item => {
              const s = object(item);
              const id = string(s?.id);
              const title = string(s?.title).trim();
              const why = string(s?.why).trim();
              const ask = string(s?.ask).trim();
              if (!id || !title || !ask) return [];
              const status: BotSuggestion['status'] = s?.status === 'started' || s?.status === 'dismissed' || s?.status === 'replaced'
                ? s.status
                : 'open';
              const link = typeof s?.link === 'string' && s.link.trim() ? s.link.trim() : undefined;
              const createdAt = typeof s?.createdAt === 'number' && Number.isFinite(s.createdAt) ? s.createdAt : 0;
              return [{
                id,
                title,
                why,
                ask,
                ...(link ? { link } : {}),
                createdAt,
                status,
                ...(typeof s?.resolvedAt === 'number' && Number.isFinite(s.resolvedAt) ? { resolvedAt: s.resolvedAt } : {}),
                runSessionId: string(s?.runSessionId),
                key: typeof s?.key === 'string' && s.key ? s.key : suggestionDedupeKey({ title, link }),
              }];
            }).slice(-MAX_STORED_SUGGESTIONS)
          : [];
        const dismissals: DismissalEntry[] = Array.isArray(rec.dismissals)
          ? rec.dismissals.flatMap(item => {
              const d = object(item);
              const title = string(d?.title).trim();
              const at = Number(d?.at ?? 0);
              if (!title || !Number.isFinite(at) || at <= 0) return [];
              return [{
                title,
                key: typeof d?.key === 'string' && d.key ? d.key : suggestionDedupeKey({ title }),
                at,
              }];
            })
          : [];
        bots[botId] = {
          ...(typeof rec.armedAt === 'number' && Number.isFinite(rec.armedAt) ? { armedAt: rec.armedAt } : {}),
          seenAt: typeof rec.seenAt === 'number' && Number.isFinite(rec.seenAt) ? rec.seenAt : 0,
          consecutiveFailures: typeof rec.consecutiveFailures === 'number' && Number.isFinite(rec.consecutiveFailures)
            ? Math.max(0, Math.floor(rec.consecutiveFailures))
            : 0,
          runs,
          suggestions,
          dismissals,
        };
      }
      this.storeCache = { version: 1, bots };
      return this.storeCache;
    } catch (error) {
      this.deps.log?.(`failed reading look-around store: ${errorMessage(error)}`);
      this.storeCache = { version: 1, bots: {} };
      return this.storeCache;
    }
  }

  private saveStore(): void {
    if (!this.storeCache) return;
    try {
      atomicWriteUtf8(this.storePath(), `${JSON.stringify(this.storeCache, null, 2)}\n`);
    } catch (error) {
      this.deps.log?.(`failed writing look-around store: ${errorMessage(error)}`);
    }
  }

  private recordFor(botId: string, now = this.now()): StoredBotLookRecord {
    const store = this.readStore();
    const current = store.bots[botId] ?? emptyBotLookRecord();
    let mutated = false;
    const prunedSuggestions = current.suggestions.map(item => {
      if (item.status === 'open' && now - item.createdAt > OPEN_EXPIRY_MS) {
        mutated = true;
        return { ...item, status: 'replaced' as const, resolvedAt: now };
      }
      return item;
    }).filter(item => item.status === 'open' || now - (item.resolvedAt ?? item.createdAt) <= DISMISSAL_RETENTION_MS)
      .slice(-MAX_STORED_SUGGESTIONS);
    const prunedDismissals = current.dismissals.filter(d => now - d.at <= DISMISSAL_RETENTION_MS);
    if (prunedSuggestions.length !== current.suggestions.length || prunedDismissals.length !== current.dismissals.length) {
      mutated = true;
    }
    if (mutated || !store.bots[botId]) {
      store.bots[botId] = {
        ...current,
        suggestions: prunedSuggestions,
        dismissals: prunedDismissals,
      };
      if (mutated) this.saveStore();
    }
    return store.bots[botId]!;
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.recoverInterruptedRuns();
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.deps.log?.(`look-around tick error: ${errorMessage(error)}`);
      }
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const active = [...this.runningByBot.values()];
    await Promise.all(active.map(run => this.stopLook(run.botId).catch(() => {})));
  }

  private recoverInterruptedRuns(): void {
    const store = this.readStore();
    const now = this.now();
    let changed = false;
    for (const rec of Object.values(store.bots)) {
      for (const run of rec.runs) {
        if (run.endedAt === undefined) {
          run.endedAt = now;
          run.status = 'stopped';
          run.error = 'Application restarted during look-around';
          changed = true;
        }
      }
    }
    if (changed) this.saveStore();
  }

  isLookAroundSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    if (this.runningBySession.has(sessionId) || this.knownSessionIds.has(sessionId)) return true;
    this.readStore();
    return this.knownSessionIds.has(sessionId);
  }

  armBot(botId: string, at = this.now()): void {
    const rec = this.recordFor(botId, at);
    if (!rec.armedAt) {
      rec.armedAt = at;
      this.saveStore();
    }
  }

  deleteBotState(botId: string): void {
    void this.stopLook(botId).catch(() => {});
    const store = this.readStore();
    if (store.bots[botId]) {
      delete store.bots[botId];
      this.saveStore();
    }
  }

  snapshotForBot(bot: BotDetail, now = this.now()): BotUpNextSnapshot {
    const rec = this.recordFor(bot.id, now);
    const active = this.runningByBot.get(bot.id);
    const latestFinished = [...rec.runs].reverse().find(r => r.endedAt !== undefined);
    const latestSuccessful = [...rec.runs].reverse().find(
      r => r.endedAt !== undefined && (r.status ? r.status === 'done' : !r.error),
    );
    const lastStartedAt = rec.runs.at(-1)?.startedAt;
    const nextAt = bot.paused || !bot.lookAround.on
      ? null
      : computeNextLookAroundSlot(bot.lookAround, now, lastStartedAt);
    let lastManualOutcome: BotManualLookOutcome | null = null;
    if (!active && latestFinished && latestFinished.trigger === 'manual' && latestFinished.endedAt !== undefined) {
      const effectiveStatus = latestFinished.status ?? (latestFinished.error ? 'failed' : 'done');
      if (effectiveStatus === 'done') {
        lastManualOutcome = {
          runId: latestFinished.sessionId,
          status: 'succeeded',
          at: latestFinished.endedAt,
          addedCount: latestFinished.addedCount ?? 0,
        };
      } else if (effectiveStatus === 'failed') {
        lastManualOutcome = {
          runId: latestFinished.sessionId,
          status: 'failed',
          at: latestFinished.endedAt,
          addedCount: 0,
          timedOut: /timed out/i.test(latestFinished.error ?? ''),
        };
      }
    }
    const openItems: BotSuggestion[] = rec.suggestions
      .filter(s => s.status === 'open')
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ runSessionId: _r, key: _k, ...pub }) => pub);
    return {
      state: {
        running: Boolean(active),
        ...(active ? { runningTrigger: active.trigger } : {}),
        ...(active?.sessionId ? { runSessionId: active.sessionId } : {}),
        ...(latestSuccessful?.endedAt ? { lastLookedAt: latestSuccessful.endedAt } : {}),
        ...(latestSuccessful?.endedAt && latestSuccessful.startedAt
          ? { tookMs: Math.max(0, latestSuccessful.endedAt - latestSuccessful.startedAt) }
          : {}),
        nextAt,
        error: !active && latestFinished?.error ? latestFinished.error : null,
        lastManualOutcome,
        seenAt: rec.seenAt,
        consecutiveFailures: rec.consecutiveFailures,
      },
      items: openItems,
    };
  }

  tick(now = this.now()): void {
    if (this.closed) return;
    const bots = this.deps.listBots();
    for (const bot of bots) {
      if (bot.paused || !bot.lookAround.on) continue;
      if (this.runningByBot.has(bot.id)) continue;
      const rec = this.recordFor(bot.id, now);
      // Scheduled runs start once the Bot has an active home session or has been explicitly armed.
      if (!bot.homeSessionId && !rec.armedAt) continue;
      const lastStartedAt = rec.runs.at(-1)?.startedAt;
      const effectiveConfig = rec.armedAt && (!bot.lookAround.since || rec.armedAt > bot.lookAround.since)
        ? { ...bot.lookAround, since: rec.armedAt }
        : bot.lookAround;
      const dueSlot = computeDueLookAroundSlot(effectiveConfig, now, lastStartedAt);
      if (dueSlot !== null) {
        void this.launchRun(bot, 'scheduled').catch(error => {
          this.deps.log?.(`scheduled look-around failed for ${bot.id}: ${errorMessage(error)}`);
        });
      }
    }
  }

  async lookNow(botId: string): Promise<BotUpNextSnapshot> {
    const bot = this.deps.getBot(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    if (bot.paused) {
      throw new IpcHandlerError('BOT_PAUSED', 'Resume this Bot before starting a look-around.');
    }
    if (this.runningByBot.has(bot.id)) {
      return this.snapshotForBot(bot);
    }
    this.armBot(bot.id);
    void this.launchRun(bot, 'manual').catch(error => {
      this.deps.log?.(`manual look-around failed for ${bot.id}: ${errorMessage(error)}`);
    });
    // Wait a tick so runningByBot is populated before returning snapshot.
    await Promise.resolve();
    return this.snapshotForBot(bot);
  }

  async stopLook(botId: string): Promise<BotUpNextSnapshot> {
    const active = this.runningByBot.get(botId);
    if (active && !active.settled) {
      active.cancelled = true;
      if (active.sessionId) {
        await this.deps.interrupt(active.sessionId).catch(() => {});
      }
      this.settleActiveRun(active, { status: 'stopped', error: null });
      await active.done;
    }
    const bot = this.deps.getBot(botId);
    if (!bot) {
      return { state: { running: false, seenAt: 0 }, items: [] };
    }
    return this.snapshotForBot(bot);
  }

  markSeen(botId: string): BotUpNextSnapshot {
    const bot = this.deps.getBot(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const now = this.now();
    const rec = this.recordFor(bot.id, now);
    rec.seenAt = now;
    this.saveStore();
    this.deps.emitChanged();
    return this.snapshotForBot(bot, now);
  }

  dismissSuggestion(botId: string, suggestionId: string): BotUpNextSnapshot {
    const bot = this.deps.getBot(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const now = this.now();
    const rec = this.recordFor(bot.id, now);
    const target = rec.suggestions.find(s => s.id === suggestionId && s.status === 'open');
    if (target) {
      target.status = 'dismissed';
      target.resolvedAt = now;
      rec.dismissals = [
        ...rec.dismissals.filter(d => d.key !== target.key),
        { key: target.key, title: target.title, at: now },
      ];
      rec.seenAt = now;
      this.saveStore();
      this.deps.emitChanged();
    }
    return this.snapshotForBot(bot, now);
  }

  async startSuggestion(
    botId: string,
    suggestionId: string,
    options?: { sendImmediately?: boolean; clientMessageId?: string },
  ): Promise<{ suggestion: BotSuggestion; sessionId: string; sent: boolean; queued?: boolean; upNext: BotUpNextSnapshot }> {
    const bot = this.deps.getBot(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const now = this.now();
    const rec = this.recordFor(bot.id, now);
    const target = rec.suggestions.find(s => s.id === suggestionId && s.status === 'open');
    if (!target) {
      throw new IpcHandlerError('NOT_FOUND', 'Suggestion is no longer open');
    }

    const { sessionId } = await this.deps.ensureBotHomeSession(bot.id);
    const sendImmediately = options?.sendImmediately !== false;
    let queued = false;
    if (sendImmediately) {
      const clientMessageId = typeof options?.clientMessageId === 'string' && options.clientMessageId.trim()
        ? options.clientMessageId.trim()
        : randomUUID();
      const sendOutcome = object(await this.deps.sendToHomeSession(sessionId, target.ask, {
        origin: 'bot-suggestion',
        composerAuthored: false,
        clientMessageId,
        displayText: target.ask,
      }) as Json);
      queued = sendOutcome?.queued === true;
    }
    target.status = 'started';
    target.resolvedAt = now;
    rec.seenAt = now;
    this.saveStore();
    this.deps.emitChanged();
    const { runSessionId: _r, key: _k, ...publicSuggestion } = target;
    return {
      suggestion: publicSuggestion,
      sessionId,
      sent: sendImmediately,
      ...(queued ? { queued: true } : {}),
      upNext: this.snapshotForBot(this.deps.getBot(bot.id) ?? bot, this.now()),
    };
  }

  executeSuggestTool(rawArgs: Json, callerSessionId: string, check: () => void): Json {
    check();
    const active = this.runningBySession.get(callerSessionId);
    if (!active || active.settled) {
      return toolText('bot_suggest_next_step can only be called from an active background look-around session.', false);
    }
    if (active.candidates.length >= BOT_SUGGESTION_LIMITS.perRun) {
      return toolText(`Already recorded the maximum of ${BOT_SUGGESTION_LIMITS.perRun} suggestions for this run. Finish your turn now.`, false);
    }
    const args = object(rawArgs) ?? {};
    const title = typeof args.title === 'string' ? args.title.trim().slice(0, BOT_SUGGESTION_LIMITS.title) : '';
    const why = typeof args.why === 'string' ? args.why.trim().slice(0, BOT_SUGGESTION_LIMITS.why) : '';
    const ask = typeof args.ask === 'string' ? args.ask.trim().slice(0, BOT_SUGGESTION_LIMITS.ask) : '';
    const rawLink = typeof args.link === 'string' ? args.link.trim().slice(0, BOT_SUGGESTION_LIMITS.link) : '';
    if (!title || !why || !ask) {
      return toolText('title, why, and ask are all required.', false);
    }
    if (SECRET_LIKE_PATTERN.test(`${title}\n${why}\n${ask}\n${rawLink}`)) {
      return toolText('Refused: suggestion text appears to contain a credential or token.', false);
    }
    let link: string | undefined;
    if (rawLink) {
      try {
        const u = new URL(rawLink);
        if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
          link = u.toString();
        }
      } catch {
        // Ignore malformed optional link.
      }
    }

    const now = this.now();
    const key = suggestionDedupeKey({ title, link });
    if (active.candidateKeys.has(key)) {
      return toolText('Already suggested in this run.', false);
    }
    const rec = this.recordFor(active.botId, now);
    const recentlyDismissed = rec.dismissals.some(d => d.key === key && now - d.at <= DISMISSAL_RETENTION_MS);
    if (recentlyDismissed) {
      return toolText('The owner dismissed this item recently. Do not suggest it again.', false);
    }

    active.candidateKeys.add(key);
    const entry: StoredSuggestionEntry = {
      id: randomUUID(),
      title,
      why,
      ask,
      ...(link ? { link } : {}),
      createdAt: now,
      status: 'open',
      runSessionId: callerSessionId,
      key,
    };
    active.candidates.push(entry);
    return toolText(JSON.stringify({
      ok: true,
      recorded: active.candidates.length,
      remainingSlots: BOT_SUGGESTION_LIMITS.perRun - active.candidates.length,
    }));
  }

  observeChatEvents(events: Json[]): void {
    for (const raw of events) {
      const ev = object(raw);
      const sessionId = typeof ev?.sessionId === 'string' ? ev.sessionId : '';
      const type = typeof ev?.type === 'string' ? ev.type : '';
      if (!sessionId || !type) continue;
      const active = this.runningBySession.get(sessionId);
      if (!active || active.settled) continue;
      if (type === 'done') {
        this.settleActiveRun(active, { status: 'done', error: null });
      } else if (type === 'interrupted') {
        this.settleActiveRun(active, { status: 'stopped', error: null });
      } else if ((type === 'api_error' && ev?.terminal === true) || type === 'auth_required') {
        const reason = string(ev?.error) || string(ev?.reason) || 'Look-around run failed';
        this.settleActiveRun(active, { status: 'failed', error: reason });
      }
    }
  }

  private settleActiveRun(
    active: ActiveLookRun,
    outcome: { status: 'done' | 'stopped' | 'failed'; error: string | null },
  ): void {
    if (active.settled) return;
    active.settled = true;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.resolveDone(outcome);
  }

  private async buildLookAroundPrompt(bot: BotDetail, rec: StoredBotLookRecord, now: number): Promise<string> {
    const items = this.deps.listBotItems(bot.id);
    const activeItems = items.filter(i => i.status !== 'done' && i.status !== 'canceled').slice(0, 15);
    const memoryText = this.deps.readBotMemoryMarkdown(bot).trim().slice(0, 4000);
    const soulText = bot.soulMarkdown.trim().slice(0, 3000);
    const projectsSummary = (await Promise.resolve(this.deps.listProjectsSummary?.() ?? '')).trim();

    const openSuggestions = rec.suggestions.filter(s => s.status === 'open');
    const recentStarted = rec.suggestions
      .filter(s => s.status === 'started' && now - (s.resolvedAt ?? s.createdAt) <= STARTED_RECALL_MS)
      .slice(-10);
    const dismissed = rec.dismissals
      .filter(d => now - d.at <= DISMISSAL_RETENTION_MS)
      .slice(-20);

    const sections: string[] = [
      `# Background Daytime Look-Around (${bot.name})`,
      'You are running a quiet, read-only daytime check-in for the owner.',
      '',
      '## Strict Rules',
      '- READ-ONLY CHECK: Do NOT edit files, do NOT commit or push, do NOT create conversations, and do NOT modify MEMORY.md or board items.',
      `- Propose between 0 and ${BOT_SUGGESTION_LIMITS.perRun} concrete, high-leverage next steps using \`bot_suggest_next_step\`.`,
      '- Every suggestion must point to a real, specific thing you verified (for example: a stalled item, dirty/failing work in a project aligned with your role, or an explicit focus topic from the owner).',
      '- Write `ask` in first-person imperative as the exact prompt the owner will send to you when clicking Start.',
      '- If nothing genuinely actionable stands out right now, make ZERO calls to `bot_suggest_next_step` and end your turn immediately.',
    ];

    if (bot.lookAround.focus) {
      sections.push(`## Owner Focus Priority\n${bot.lookAround.focus}`);
    }
    if (soulText) {
      sections.push(`## Your Standing Role (SOUL.md)\n${soulText}`);
    }
    if (memoryText) {
      sections.push(`## Persistent Memory (MEMORY.md)\n${memoryText}`);
    }
    if (activeItems.length > 0) {
      sections.push([
        '## Active Tracked Items on Your Board',
        ...activeItems.map(i => `- [${i.status}] ${i.title}${i.summary ? ` — ${i.summary.slice(0, 160)}` : ''}`),
      ].join('\n'));
    }
    if (projectsSummary) {
      sections.push(`## Saved Projects on This Computer\n${projectsSummary}`);
    }
    if (openSuggestions.length > 0) {
      sections.push([
        '## Currently Open Suggestions (Re-suggest only if still relevant; omit stale ones)',
        ...openSuggestions.map(s => `- ${s.title}: ${s.why}`),
      ].join('\n'));
    }
    if (recentStarted.length > 0) {
      sections.push([
        '## Recently Accepted by Owner (Signal of Useful Granularity)',
        ...recentStarted.map(s => `- ${s.title}`),
      ].join('\n'));
    }
    if (dismissed.length > 0) {
      sections.push([
        '## Dismissed by Owner (Strictly Off-Limits — Never Re-Suggest)',
        ...dismissed.map(d => `- ${d.title}`),
      ].join('\n'));
    }

    return sections.join('\n\n');
  }

  private async launchRun(bot: BotDetail, trigger: 'scheduled' | 'manual'): Promise<void> {
    if (this.runningByBot.has(bot.id) || this.closed) return;
    const startedAt = this.now();
    let resolveDone!: (outcome: { status: 'done' | 'stopped' | 'failed'; error: string | null }) => void;
    const done = new Promise<{ status: 'done' | 'stopped' | 'failed'; error: string | null }>(resolve => {
      resolveDone = resolve;
    });

    const active: ActiveLookRun = {
      botId: bot.id,
      sessionId: '',
      startedAt,
      trigger,
      bound: false,
      settled: false,
      cancelled: false,
      candidates: [],
      candidateKeys: new Set(),
      resolveDone,
      done,
    };
    this.runningByBot.set(bot.id, active);

    const rec = this.recordFor(bot.id, startedAt);
    this.deps.emitChanged();

    let createdSessionId = '';
    try {
      const readOnlyPolicy: RuntimePolicy = {
        ...presetRuntimePolicy('auto'),
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
      };
      const created = object(await this.deps.newSession({
        title: `${bot.name} · Look-around`,
        localWorkdir: bot.botDir,
        runtimePolicyOverride: readOnlyPolicy,
        ...(bot.homeSessionId
          ? { inheritModelFromSessionId: bot.homeSessionId }
          : {
            ...(bot.model ? { modelOverride: bot.model } : {}),
            ...(bot.thinkingLevel ? { thinkingOverride: bot.thinkingLevel, preserveThinkingDefault: true } : {}),
          }),
        orchestrationModeOverride: false,
        ultraModeOverride: false,
        hostMetadata: {
          threadSource: 'bot',
          botId: bot.id,
          botRole: 'look-around',
        },
        beforeInit: rendererId => {
          this.knownSessionIds.add(rendererId);
          return () => {
            this.knownSessionIds.delete(rendererId);
          };
        },
      }));
      createdSessionId = string(created?.id);
      if (!createdSessionId) {
        throw new Error('Look-around did not receive a session identity');
      }
      active.sessionId = createdSessionId;
      active.bound = true;
      this.knownSessionIds.add(createdSessionId);
      this.runningBySession.set(createdSessionId, active);

      rec.runs = [
        ...rec.runs,
        { sessionId: createdSessionId, startedAt, trigger },
      ].slice(-MAX_STORED_RUNS);
      this.saveStore();
      this.deps.emitChanged();

      if (active.cancelled || this.closed) {
        this.settleActiveRun(active, { status: 'stopped', error: null });
      } else {
        active.timer = setTimeout(() => {
          if (!active.settled) {
            void this.deps.interrupt(createdSessionId).catch(() => {});
            this.settleActiveRun(active, { status: 'failed', error: 'Look-around timed out' });
          }
        }, LOOK_RUN_TIMEOUT_MS);
        active.timer.unref?.();

        const prompt = await this.buildLookAroundPrompt(bot, rec, startedAt);
        await this.deps.send(createdSessionId, prompt, {
          origin: 'bot-look-around',
          botId: bot.id,
          triggerType: trigger,
        });
      }

      const outcome = await active.done;
      const finishedAt = this.now();
      const latestRec = this.recordFor(bot.id, finishedAt);
      const runEntry = latestRec.runs.find(r => r.sessionId === createdSessionId);
      if (runEntry) {
        runEntry.endedAt = finishedAt;
        runEntry.status = outcome.status;
        runEntry.error = outcome.error;
      }

      if (outcome.status === 'done') {
        latestRec.consecutiveFailures = 0;
        const incomingByKey = new Map(active.candidates.map(c => [c.key, c]));
        const updatedExisting = latestRec.suggestions.map(existing => {
          if (existing.status !== 'open') return existing;
          const refreshed = incomingByKey.get(existing.key);
          if (refreshed) {
            incomingByKey.delete(existing.key);
            return {
              ...existing,
              title: refreshed.title,
              why: refreshed.why,
              ask: refreshed.ask,
              ...(refreshed.link ? { link: refreshed.link } : {}),
              runSessionId: createdSessionId,
            };
          }
          return { ...existing, status: 'replaced' as const, resolvedAt: finishedAt };
        });
        const newlyAdded = [...incomingByKey.values()];
        if (runEntry) {
          runEntry.addedCount = newlyAdded.length;
        }
        latestRec.suggestions = [
          ...updatedExisting,
          ...newlyAdded,
        ].slice(-MAX_STORED_SUGGESTIONS);
      } else if (outcome.status === 'failed') {
        this.deps.log?.(`look-around failed for ${bot.id} (${trigger}): ${outcome.error || 'unknown error'}`);
        if (trigger === 'scheduled') {
          latestRec.consecutiveFailures += 1;
          if (latestRec.consecutiveFailures >= MAX_CONSECUTIVE_AUTO_FAILURES) {
            await Promise.resolve(
              this.deps.autoDisableBotLookAround(bot.id, outcome.error || 'Repeated look-around failures'),
            ).catch(() => {});
          }
        }
      }
      this.saveStore();
    } catch (error) {
      const finishedAt = this.now();
      const msg = errorMessage(error);
      this.deps.log?.(`look-around failed for ${bot.id} (${trigger}): ${msg}`);
      this.settleActiveRun(active, { status: 'failed', error: msg });
      const latestRec = this.recordFor(bot.id, finishedAt);
      const runEntry = createdSessionId ? latestRec.runs.find(r => r.sessionId === createdSessionId) : undefined;
      if (runEntry) {
        runEntry.endedAt = finishedAt;
        runEntry.status = 'failed';
        runEntry.error = msg;
      } else {
        latestRec.runs = [
          ...latestRec.runs,
          { sessionId: `failed-${startedAt}`, startedAt, endedAt: finishedAt, status: 'failed' as const, error: msg, trigger },
        ].slice(-MAX_STORED_RUNS);
      }
      if (trigger === 'scheduled') {
        latestRec.consecutiveFailures += 1;
        if (latestRec.consecutiveFailures >= MAX_CONSECUTIVE_AUTO_FAILURES) {
          await Promise.resolve(this.deps.autoDisableBotLookAround(bot.id, msg)).catch(() => {});
        }
      }
      this.saveStore();
    } finally {
      if (active.timer) clearTimeout(active.timer);
      this.runningByBot.delete(bot.id);
      if (createdSessionId) {
        this.runningBySession.delete(createdSessionId);
        if (this.deps.retireSession) {
          await this.deps.retireSession(createdSessionId).catch(() => {});
        }
      }
      this.deps.emitChanged();
    }
  }
}
