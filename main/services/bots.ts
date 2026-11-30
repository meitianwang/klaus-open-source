import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Json } from '../ipc/contract';
import type { BotReference } from '../../shared/composer-reference-scan';
import { IpcHandlerError } from '../ipc/registry';
import { isFailure, kvGet, kvSet } from './settings';
import { SIDEBAR_PROMOTE_ON_REPLY_KEY, isSidebarPromoteOnReplyEnabled } from '../../shared/sidebar-preferences';
import { encodeDelegationEnvelope } from '../../contracts/thread-delegation';
import type { DelegationDeliveryRequest, DelegationDeliveryResult } from '../sessions/service';
import { cronToolScheduleLabel, toolText } from './cron-tools';
import { object, string, type JsonObject } from './service-types';
import {
  BOT_AVATAR_FILENAMES,
  BOT_ITEM_STATUSES,
  BOT_TEMPLATES,
  DEFAULT_BOT_LOOK_AROUND,
  MAX_BOT_AVATAR_BYTES,
  botAvatarMimeForFilename,
  isBotAutonomy,
  isBotGlyph,
  isBotItemStatus,
  isBotTone,
  isSafeBotAvatarFilename,
  normalizeBotIdArray,
  normalizeBotLookAround,
  normalizeBotSkills,
  parseBotAvatarDataUrl,
  patchBotLookAround,
  projectMemorySlugForPath,
  type BotActivitySnapshot,
  type BotAutomationRunInfo,
  type BotAutomationSummary,
  type BotAutonomy,
  type BotAvatarFilename,
  type BotAvatarMime,
  type BotChannelSessionSummary,
  type BotChannelSummary,
  type BotCreateInput,
  type BotDetail,
  type BotGlyph,
  type BotGroupListSnapshot,
  type BotGroupPushEvent,
  type BotGroupRoomDetail,
  type BotGroupSummary,
  type BotItem,
  type BotItemNote,
  type BotItemStatus,
  type BotItemUpsertInput,
  type BotListSnapshot,
  type BotMemorySnapshot,
  type BotRecord,
  type BotSuggestion,
  type BotSystemConnectorSummary,
  type BotTone,
  type BotUpdateInput,
  type BotUpNextSnapshot,
} from '../../shared/bots';
import type { RuntimePolicy } from '../../contracts/runtime-settings';
import { BOT_SUGGEST_NEXT_STEP_TOOL_SPEC, BotLookAroundService } from './bot-look-around';
import { BotGroupsService } from './bot-groups';

const BOTS_SEEDED_KEY = 'bots.seeded_default';
const BOTS_ORDER_KEY = 'bots.sidebar_order';
const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MAX_BOTS = 64;
const MAX_SOUL_CHARS = 32_000;
const MAX_MEMORY_CHARS = 64_000;
const MAX_ITEMS_PER_BOT = 200;
const MAX_ITEM_NOTES = 40;

export const SEND_MESSAGE_TO_BOT_TOOL_SPEC: JsonObject = {
  type: 'function',
  name: 'send_message_to_bot',
  readOnly: false,
  description: 'Send a focused collaboration request or handoff to one peer Bot on this computer. Pass the target botId and a clear, self-contained prompt. Single-target peer requests run directly; do not loop back on status-only notifications.',
  inputSchema: {
    type: 'object',
    properties: {
      botId: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'Identifier of the peer Bot to message.',
      },
      prompt: {
        type: 'string',
        minLength: 1,
        maxLength: 16_000,
        description: 'Clear, human-readable instructions or context for the peer Bot.',
      },
    },
    required: ['botId', 'prompt'],
    additionalProperties: false,
  },
};

export const BOT_MANAGE_ITEM_TOOL_SPEC: JsonObject = {
  type: 'function',
  name: 'bot_manage_item',
  readOnly: false,
  description: 'List, create, or update tracked coordination items on this Bot\'s board. Use this to track multi-step work across projects, link dispatched thread IDs, ask the user a blocking question (`status: "needs_you"` with `question`), or mark finished items `done`.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'upsert', 'delete'],
        description: 'Board action to perform.',
      },
      id: {
        type: 'string',
        description: 'Existing item ID when updating or deleting; omit to create a new item.',
      },
      title: {
        type: 'string',
        description: 'Short, concrete item title.',
      },
      summary: {
        type: 'string',
        description: 'Current progress summary or scope.',
      },
      status: {
        type: 'string',
        enum: [...BOT_ITEM_STATUSES],
        description: 'Current status: needs_you, working, waiting, planned, done, or canceled.',
      },
      question: {
        type: 'string',
        description: 'Concrete decision or input needed from the user when status is needs_you.',
      },
      linkedSessionIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Conversation IDs created or coordinated for this item.',
      },
      linkedAutomationIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Scheduled task IDs linked to this item.',
      },
      note: {
        type: 'string',
        description: 'Optional progress note appended to the item timeline.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

export const BOT_TOOL_SPECS: readonly JsonObject[] = [
  SEND_MESSAGE_TO_BOT_TOOL_SPEC,
  BOT_MANAGE_ITEM_TOOL_SPEC,
  BOT_SUGGEST_NEXT_STEP_TOOL_SPEC,
];

export const BOT_TOOL_NAMES: ReadonlySet<string> = new Set(
  BOT_TOOL_SPECS.map(spec => String(spec.name)),
);

export function withBotToolsGate(
  definitions: Json[],
  enabled: boolean,
  isCoordinatorBot = true,
  isLookAroundSession = false,
): Json[] {
  return definitions.filter(spec => {
    const name = String(object(spec)?.name ?? '');
    if (!BOT_TOOL_NAMES.has(name)) return true;
    if (!enabled) return false;
    if (name === 'bot_suggest_next_step') return isLookAroundSession;
    if (isLookAroundSession) return false;
    if (name === 'bot_manage_item' && !isCoordinatorBot) return false;
    return true;
  });
}

export interface BotsServiceDeps {
  configRoot: string;
  sessions: {
    newSession(options: {
      localWorkdir?: string;
      title?: string;
      runtimePolicyOverride?: RuntimePolicy;
      hostMetadata?: Record<string, Json>;
    }): Promise<Json>;
    rename(id: string, title: string): Promise<null>;
    retireSession?(id: string): Promise<unknown>;
    deliverDelegation(targetId: string, request: DelegationDeliveryRequest): Promise<DelegationDeliveryResult>;
    listSessions?(options?: { includeArchived?: boolean }): Promise<Json>;
    threadRow?(id: string): Promise<{ archived?: boolean } | undefined>;
    setArchived?(id: string, archived: boolean): Promise<Json>;
    send?(id: string, prompt: string, displayMetadata?: JsonObject, mediaPaths?: string[]): Promise<unknown>;
    interrupt?(id: string): Promise<unknown>;
  };
  bindSessionWorkdir?: (sessionId: string, workdir: string) => void;
  onHomeSessionCreated?: (row: JsonObject) => void;
  onSessionContextChanged?: (sessionId?: string) => void;
  onBotConnectorsChanged?: (sessionId?: string) => Promise<void> | void;
  projectsSummary?: () => Promise<string> | string;
  cronStore?: {
    listTasks(): JsonObject[];
    listRuns(filters?: JsonObject): JsonObject[];
  };
  cronRuntime?: {
    status(): JsonObject;
  };
  channels?: () => JsonObject[];
  channelContextForSession?: (sessionId: string) => JsonObject | undefined;
  connectors?: {
    list(): Promise<JsonObject[]>;
    toggle(payload: JsonObject): Promise<JsonObject>;
  };
  emitChanged?: (snapshot: BotListSnapshot) => void;
  emitGroupEvent?: (event: BotGroupPushEvent) => void;
  log?: (message: string) => void;
  now?: () => number;
}

function defaultBotSeedContent(isZh: boolean): { name: string; description: string; soulMarkdown: string } {
  if (isZh) {
    return {
      name: '默认 Bot',
      description: '日常任务接待与跨项目会话调度入口，可随时改名、定制职责或新建更多专门 Bot。',
      soulMarkdown: [
        '# 职责说明',
        '你是用户的常驻协作 Bot，负责日常问答接待，以及按需求在任意代码项目或普通会话中派发、跟进具体工作。',
        '',
        '## 协作与派单约定',
        '- 简单问题直接回答，保持当前常驻对话轻快响应。',
        '- 遇到耗时开发、视频制作、多文件修改或跨项目任务时，调用 `list_projects` 查看项目并用 `create_thread` 创建专门会话执行（代码仓库并行改动优先选 `worktree`），把任务卡发在回复里后立即结束本轮，无需轮询等待。',
        '- 多步或跨项目事项可用 `bot_manage_item` 记录在右侧事项账本；需要用户拍板时标为 `needs_you`。',
        '- 当有其他专职同僚 Bot（如剪辑、运维、调研）更适合某项工作时，可用 `send_message_to_bot` 请对方协助。',
      ].join('\n'),
    };
  }
  return {
    name: 'Default Bot',
    description: 'Everyday intake and cross-project task router. Rename, customize, or add specialist Bots anytime.',
    soulMarkdown: [
      '# Role',
      'You are a persistent peer Bot that handles quick requests directly and coordinates project or regular conversations across this computer.',
      '',
      '## Coordination Rules',
      '- Keep this home conversation fast and concise.',
      '- For multi-step repository work, media production, or parallel tasks, inspect saved folders via `list_projects`, dispatch a dedicated conversation via `create_thread` (prefer `worktree` for parallel Git changes), emit `::created-thread{threadId="..."}`, and finish your turn immediately without polling.',
      '- Track multi-step items on your board with `bot_manage_item` and mark genuine user blockers as `needs_you`.',
      '- When a specialist peer Bot is a better fit for part of a request, hand off that slice with `send_message_to_bot`.',
    ].join('\n'),
  };
}

function atomicWriteUtf8(filePath: string, content: string): void {
  const dir = resolve(filePath, '..');
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tempPath, content, 'utf8');
  renameSync(tempPath, filePath);
}

function atomicWriteBytes(filePath: string, content: Buffer): void {
  const dir = resolve(filePath, '..');
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tempPath, content);
  renameSync(tempPath, filePath);
}

function hasValidImageMagicBytes(bytes: Buffer, mime: BotAvatarMime): boolean {
  if (mime === 'image/png') {
    return (
      bytes.length >= 8
      && bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && bytes[4] === 0x0d
      && bytes[5] === 0x0a
      && bytes[6] === 0x1a
      && bytes[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  return false;
}

function decodeValidatedBotAvatar(rawDataUrl: unknown): {
  filename: BotAvatarFilename;
  mime: BotAvatarMime;
  bytes: Buffer;
} {
  const parsed = parseBotAvatarDataUrl(rawDataUrl);
  if (!parsed) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Invalid Bot avatar image format');
  }
  const bytes = Buffer.from(parsed.base64, 'base64');
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_BOT_AVATAR_BYTES) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Bot avatar image exceeds maximum size (512 KB)');
  }
  if (!hasValidImageMagicBytes(bytes, parsed.mime)) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Invalid Bot avatar image content');
  }
  return { filename: parsed.filename, mime: parsed.mime, bytes };
}

function parseOrder(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && BOT_ID_PATTERN.test(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseStoredItems(botId: string, rawText: string): BotItem[] {
  try {
    const parsed = JSON.parse(rawText);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
    const out: BotItem[] = [];
    for (const raw of list) {
      const row = object(raw);
      const id = typeof row?.id === 'string' && row.id.trim() ? row.id.trim().slice(0, 80) : '';
      const title = typeof row?.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 200) : '';
      if (!id || !title) continue;
      const status: BotItemStatus = isBotItemStatus(row?.status) ? row.status : 'working';
      const summary = typeof row?.summary === 'string' ? row.summary.trim().slice(0, 2000) : '';
      const question = typeof row?.question === 'string' && row.question.trim() ? row.question.trim().slice(0, 1000) : null;
      const snoozedUntil = typeof row?.snoozedUntil === 'number' && Number.isFinite(row.snoozedUntil) ? row.snoozedUntil : null;
      const linkedSessionIds = normalizeBotIdArray(row?.linkedSessionIds, 32);
      const linkedAutomationIds = normalizeBotIdArray(row?.linkedAutomationIds, 32);
      const notesRaw = Array.isArray(row?.notes) ? row.notes : [];
      const notes: BotItemNote[] = [];
      for (const n of notesRaw.slice(-MAX_ITEM_NOTES)) {
        const no = object(n);
        const text = typeof no?.text === 'string' ? no.text.trim().slice(0, 2000) : '';
        if (!text) continue;
        const role = no?.role === 'user' || no?.role === 'bot' || no?.role === 'system' ? no.role : 'bot';
        notes.push({
          id: typeof no?.id === 'string' && no.id ? no.id : randomUUID(),
          role,
          text,
          at: typeof no?.at === 'number' && Number.isFinite(no.at) ? no.at : Date.now(),
        });
      }
      const createdAt = typeof row?.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : Date.now();
      const updatedAt = typeof row?.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
      out.push({
        id,
        botId,
        title,
        summary,
        status,
        question,
        snoozedUntil,
        linkedSessionIds,
        linkedAutomationIds,
        notes,
        createdAt,
        updatedAt,
      });
      if (out.length >= MAX_ITEMS_PER_BOT) break;
    }
    return out;
  } catch {
    return [];
  }
}

interface WorkerDigestEntry {
  sessionId: string;
  title: string;
  outcome: 'done' | 'failed' | 'waiting';
  detail: string;
  at: number;
}

export class BotsService {
  private readonly homeSessionCreations = new Map<string, Promise<string>>();
  private readonly workerOwnerBySession = new Map<string, { botId: string; title: string }>();
  private readonly coordinatorSessionToBot = new Map<string, string>();
  private readonly workerDigestsByBot = new Map<string, WorkerDigestEntry[]>();
  private readonly boundHomeWorkdirs = new Set<string>();
  private readonly avatarDataCache = new Map<string, { filename: BotAvatarFilename; mtimeMs: number; size: number; dataUrl: string }>();
  readonly lookAround: BotLookAroundService;
  readonly groups: BotGroupsService;

  constructor(private readonly deps: BotsServiceDeps) {
    this.lookAround = new BotLookAroundService({
      configRoot: deps.configRoot,
      listBots: () => this.list().bots,
      getBot: id => this.get(id),
      listBotItems: id => {
        try {
          return this.listItems(id);
        } catch {
          return [];
        }
      },
      readBotMemoryMarkdown: bot => {
        try {
          return this.readMemory({ id: bot.id }).memoryMarkdown;
        } catch {
          return '';
        }
      },
      autoDisableBotLookAround: async (botId, reason) => {
        this.deps.log?.(`auto-disabling lookAround for ${botId}: ${reason}`);
        await this.update({ id: botId, lookAround: { on: false } }).catch(() => {});
      },
      ensureBotHomeSession: botId => this.ensureHomeSession(botId),
      newSession: options => deps.sessions.newSession(options),
      send: async (id, prompt, displayMetadata) => {
        if (!deps.sessions.send) throw new Error('Session send capability unavailable');
        return deps.sessions.send(id, prompt, displayMetadata);
      },
      interrupt: async id => {
        if (!deps.sessions.interrupt) return;
        await deps.sessions.interrupt(id);
      },
      retireSession: deps.sessions.retireSession ? id => deps.sessions.retireSession!(id) : undefined,
      sendToHomeSession: async (sessionId, text) => {
        if (!deps.sessions.send) throw new Error('Session send capability unavailable');
        return deps.sessions.send(sessionId, text);
      },
      listProjectsSummary: deps.projectsSummary,
      isChineseLocale: () => this.isChineseLocale(),
      emitChanged: () => this.notifyChanged(),
      log: deps.log,
      now: deps.now,
    });

    this.groups = new BotGroupsService({
      configRoot: deps.configRoot,
      listBots: () => this.list().bots,
      getBot: id => this.get(id),
      registerCoordinatorSession: (sessionId, botId) => this.registerCoordinatorSession(sessionId, botId),
      unregisterCoordinatorSession: sessionId => this.coordinatorSessionToBot.delete(sessionId),
      bindSessionWorkdir: deps.bindSessionWorkdir,
      newSession: options => deps.sessions.newSession(options),
      send: async (id, prompt, displayMetadata, mediaPaths) => {
        if (!deps.sessions.send) throw new Error('Session send capability unavailable');
        return deps.sessions.send(id, prompt, displayMetadata, mediaPaths);
      },
      interrupt: async id => {
        if (!deps.sessions.interrupt) return;
        await deps.sessions.interrupt(id);
      },
      retireSession: deps.sessions.retireSession ? id => deps.sessions.retireSession!(id) : undefined,
      isChineseLocale: () => this.isChineseLocale(),
      emitGroupEvent: event => deps.emitGroupEvent?.(event),
      log: deps.log,
      now: deps.now,
    });
  }

  startBackgroundServices(): void {
    this.lookAround.start();
  }

  async close(): Promise<void> {
    await Promise.all([
      this.lookAround.close().catch(() => {}),
      this.groups.close().catch(() => {}),
    ]);
  }

  isLookAroundSession(sessionId: string | null | undefined): boolean {
    return this.lookAround.isLookAroundSession(sessionId);
  }

  isBotWorkspacePath(dirPath: string | null | undefined): boolean {
    if (!dirPath || typeof dirPath !== 'string') return false;
    const trimmed = dirPath.trim();
    if (!trimmed) return false;
    const root = resolve(this.botsRoot());
    const candidate = resolve(trimmed);
    return candidate === root || candidate.startsWith(`${root}/`) || candidate.startsWith(`${root}\\`);
  }

  mobileOverview(): {
    bots: BotListSnapshot;
    groups: BotGroupListSnapshot;
    summaryByBotId: Record<string, { needsYouCount: number; activeItemCount: number; unseenSuggestions: number }>;
  } {
    const bots = this.list();
    const groups = this.listGroups();
    const now = this.deps.now ? this.deps.now() : Date.now();
    const summaryByBotId: Record<string, { needsYouCount: number; activeItemCount: number; unseenSuggestions: number }> = {};
    for (const bot of bots.bots) {
      const items = this.listItems(bot.id);
      let needsYouCount = 0;
      let activeItemCount = 0;
      for (const item of items) {
        if (item.status === 'done' || item.status === 'canceled') continue;
        activeItemCount += 1;
        if (item.status === 'needs_you' && !(item.snoozedUntil && item.snoozedUntil > now)) {
          needsYouCount += 1;
        }
      }
      const upNext = this.lookAround.snapshotForBot(bot);
      const seenAt = upNext.state.seenAt || 0;
      let unseenSuggestions = 0;
      for (const suggestion of upNext.items) {
        if (suggestion.status === 'open' && suggestion.createdAt > seenAt) {
          unseenSuggestions += 1;
        }
      }
      summaryByBotId[bot.id] = { needsYouCount, activeItemCount, unseenSuggestions };
    }
    return { bots, groups, summaryByBotId };
  }

  private botsRoot(): string {
    return join(this.deps.configRoot, 'bots');
  }

  private botDir(botId: string): string {
    if (!BOT_ID_PATTERN.test(botId)) throw new IpcHandlerError('INVALID_ARGUMENT', 'Invalid Bot identifier');
    return join(this.botsRoot(), botId);
  }

  private botJsonPath(botId: string): string {
    return join(this.botDir(botId), 'bot.json');
  }

  private soulPath(botId: string): string {
    return join(this.botDir(botId), 'SOUL.md');
  }

  private localMemoryPath(botDir: string): string {
    return join(botDir, 'MEMORY.md');
  }

  private engineProjectMemoryPath(botDir: string): string {
    const slug = projectMemorySlugForPath(resolve(botDir));
    return join(this.deps.configRoot, 'projects', slug, 'memory', 'MEMORY.md');
  }

  private itemsPath(botId: string): string {
    return join(this.botDir(botId), 'items.json');
  }

  private readKv(key: string): string | undefined {
    const val = kvGet(key, this.deps.configRoot);
    return isFailure(val) || val === null ? undefined : val;
  }

  private isChineseLocale(): boolean {
    const lang = this.readKv('language');
    if (lang === 'en') return false;
    if (lang === 'zh') return true;
    return true;
  }

  private ensureBotFolderScaffold(botDir: string): void {
    mkdirSync(botDir, { recursive: true });
    mkdirSync(join(botDir, 'memory'), { recursive: true });
    const localMem = this.localMemoryPath(botDir);
    const engineMem = this.engineProjectMemoryPath(botDir);
    if (!existsSync(localMem)) {
      const seedText = existsSync(engineMem) ? readFileSync(engineMem, 'utf8') : '';
      atomicWriteUtf8(localMem, seedText);
    } else if (!existsSync(engineMem)) {
      const text = readFileSync(localMem, 'utf8');
      if (text.trim()) atomicWriteUtf8(engineMem, text);
    }
  }

  private ensureInitialSeed(): void {
    const root = this.botsRoot();
    mkdirSync(root, { recursive: true });
    if (this.readKv(BOTS_SEEDED_KEY) === '1') return;
    const existing = this.readAllRecordsRaw();
    if (existing.length > 0) {
      kvSet(BOTS_SEEDED_KEY, '1', this.deps.configRoot);
      return;
    }
    const now = Date.now();
    const seed = defaultBotSeedContent(this.isChineseLocale());
    const id = 'default';
    const record: BotRecord = {
      id,
      name: seed.name,
      glyph: 'bot',
      tone: 'slate',
      description: seed.description,
      skills: [],
      autonomy: 'ask',
      paused: false,
      boundChannels: [],
      disabledConnectors: [],
      lookAround: { ...DEFAULT_BOT_LOOK_AROUND, since: now },
      homeSessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.writeBotFiles(record, seed.soulMarkdown);
    kvSet(BOTS_ORDER_KEY, JSON.stringify([id]), this.deps.configRoot);
    kvSet(BOTS_SEEDED_KEY, '1', this.deps.configRoot);
  }

  private writeBotFiles(record: BotRecord, soulMarkdown?: string): void {
    const dir = this.botDir(record.id);
    this.ensureBotFolderScaffold(dir);
    atomicWriteUtf8(this.botJsonPath(record.id), `${JSON.stringify(record, null, 2)}\n`);
    if (soulMarkdown !== undefined) {
      atomicWriteUtf8(this.soulPath(record.id), `${soulMarkdown.replace(/\r\n/g, '\n').trimEnd()}\n`);
    }
  }

  private toPlainRecord(detail: BotDetail): BotRecord {
    return {
      id: detail.id,
      name: detail.name,
      glyph: detail.glyph,
      tone: detail.tone,
      ...(detail.avatarFile ? { avatarFile: detail.avatarFile } : {}),
      description: detail.description,
      skills: detail.skills,
      autonomy: detail.autonomy,
      paused: detail.paused,
      boundChannels: detail.boundChannels,
      disabledConnectors: detail.disabledConnectors,
      lookAround: detail.lookAround,
      homeSessionId: detail.homeSessionId,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
    };
  }

  private writeAvatarFiles(
    botId: string,
    decoded: { filename: BotAvatarFilename; mime: BotAvatarMime; bytes: Buffer } | null,
  ): BotAvatarFilename | null {
    const dir = this.botDir(botId);
    this.ensureBotFolderScaffold(dir);
    if (!decoded) {
      for (const candidate of BOT_AVATAR_FILENAMES) {
        rmSync(join(dir, candidate), { force: true });
      }
      this.avatarDataCache.delete(botId);
      return null;
    }
    const target = join(dir, decoded.filename);
    atomicWriteBytes(target, decoded.bytes);
    for (const candidate of BOT_AVATAR_FILENAMES) {
      if (candidate !== decoded.filename) {
        rmSync(join(dir, candidate), { force: true });
      }
    }
    try {
      const st = statSync(target);
      this.avatarDataCache.set(botId, {
        filename: decoded.filename,
        mtimeMs: st.mtimeMs,
        size: st.size,
        dataUrl: `data:${decoded.mime};base64,${decoded.bytes.toString('base64')}`,
      });
    } catch {
      this.avatarDataCache.delete(botId);
    }
    return decoded.filename;
  }

  private resolveAvatarForDir(
    botId: string,
    dir: string,
    rawAvatarFile: unknown,
  ): { avatarFile: BotAvatarFilename | null; avatarDataUrl: string | null } {
    let chosen: BotAvatarFilename | null = null;
    if (isSafeBotAvatarFilename(rawAvatarFile) && existsSync(join(dir, rawAvatarFile))) {
      chosen = rawAvatarFile;
    } else if (rawAvatarFile === undefined) {
      for (const candidate of BOT_AVATAR_FILENAMES) {
        if (existsSync(join(dir, candidate))) {
          chosen = candidate;
          break;
        }
      }
    }
    if (!chosen) {
      this.avatarDataCache.delete(botId);
      return { avatarFile: null, avatarDataUrl: null };
    }
    const fullPath = join(dir, chosen);
    const mime = botAvatarMimeForFilename(chosen);
    if (!mime) return { avatarFile: null, avatarDataUrl: null };
    try {
      const st = statSync(fullPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_BOT_AVATAR_BYTES) {
        return { avatarFile: null, avatarDataUrl: null };
      }
      const cached = this.avatarDataCache.get(botId);
      if (
        cached
        && cached.filename === chosen
        && cached.mtimeMs === st.mtimeMs
        && cached.size === st.size
      ) {
        return { avatarFile: chosen, avatarDataUrl: cached.dataUrl };
      }
      const bytes = readFileSync(fullPath);
      if (!hasValidImageMagicBytes(bytes, mime)) {
        return { avatarFile: null, avatarDataUrl: null };
      }
      const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
      this.avatarDataCache.set(botId, {
        filename: chosen,
        mtimeMs: st.mtimeMs,
        size: st.size,
        dataUrl,
      });
      return { avatarFile: chosen, avatarDataUrl: dataUrl };
    } catch {
      return { avatarFile: null, avatarDataUrl: null };
    }
  }

  private readRecord(botId: string): BotDetail | null {
    if (!BOT_ID_PATTERN.test(botId)) return null;
    const jsonFile = this.botJsonPath(botId);
    if (!existsSync(jsonFile)) return null;
    try {
      const raw = JSON.parse(readFileSync(jsonFile, 'utf8')) as Record<string, unknown>;
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : botId;
      const glyph: BotGlyph = isBotGlyph(raw.glyph) ? raw.glyph : 'bot';
      const tone: BotTone = isBotTone(raw.tone) ? raw.tone : 'slate';
      const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 280) : '';
      const skills = normalizeBotSkills(raw.skills);
      const autonomy: BotAutonomy = isBotAutonomy(raw.autonomy) ? raw.autonomy : 'ask';
      const paused = raw.paused === true;
      const boundChannels = normalizeBotIdArray(raw.boundChannels, 16);
      const disabledConnectors = normalizeBotIdArray(raw.disabledConnectors, 32);
      const lookAround = normalizeBotLookAround(raw.lookAround);
      const homeSessionId = typeof raw.homeSessionId === 'string' && raw.homeSessionId.trim() ? raw.homeSessionId.trim() : null;
      const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
      const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;
      const soulFile = this.soulPath(botId);
      const soulMarkdown = existsSync(soulFile) ? readFileSync(soulFile, 'utf8') : '';
      const dir = this.botDir(botId);
      const { avatarFile, avatarDataUrl } = this.resolveAvatarForDir(botId, dir, raw.avatarFile);
      return {
        id: botId,
        name,
        glyph,
        tone,
        ...(avatarFile ? { avatarFile } : {}),
        avatarDataUrl,
        description,
        skills,
        autonomy,
        paused,
        boundChannels,
        disabledConnectors,
        lookAround,
        homeSessionId,
        createdAt,
        updatedAt,
        soulMarkdown,
        botDir: dir,
        memoryPath: this.localMemoryPath(dir),
      };
    } catch (error) {
      this.deps.log?.(`failed reading bot ${botId}: ${String(error)}`);
      return null;
    }
  }

  private readAllRecordsRaw(): BotDetail[] {
    const root = this.botsRoot();
    if (!existsSync(root)) return [];
    const entries = readdirSync(root);
    const out: BotDetail[] = [];
    for (const entry of entries) {
      if (!BOT_ID_PATTERN.test(entry)) continue;
      const full = join(root, entry);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      const detail = this.readRecord(entry);
      if (detail) out.push(detail);
    }
    return out;
  }

  list(): BotListSnapshot {
    this.ensureInitialSeed();
    const raw = this.readAllRecordsRaw();
    const byId = new Map(raw.map(bot => [bot.id, bot]));
    const storedOrder = parseOrder(this.readKv(BOTS_ORDER_KEY));
    const ordered: BotDetail[] = [];
    const seen = new Set<string>();
    for (const id of storedOrder) {
      const bot = byId.get(id);
      if (bot) {
        ordered.push(bot);
        seen.add(id);
      }
    }
    const rest = raw.filter(bot => !seen.has(bot.id)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const bot of rest) ordered.push(bot);
    const order = ordered.map(bot => bot.id);
    return {
      bots: ordered,
      order,
      seededDefault: this.readKv(BOTS_SEEDED_KEY) === '1',
    };
  }

  get(botId: string): BotDetail | null {
    this.ensureInitialSeed();
    return this.readRecord(botId);
  }

  botByHomeSession(sessionId: string | null | undefined): BotDetail | null {
    if (!sessionId) return null;
    const { bots } = this.list();
    return bots.find(bot => bot.homeSessionId === sessionId) ?? null;
  }

  botByBoundChannel(channelId: string | null | undefined): BotDetail | null {
    if (!channelId) return null;
    const normalized = channelId.trim();
    if (!normalized) return null;
    const { bots } = this.list();
    return bots.find(bot => bot.boundChannels.includes(normalized)) ?? null;
  }

  registerCoordinatorSession(sessionId: string, botId: string): void {
    if (!sessionId || !botId) return;
    this.coordinatorSessionToBot.set(sessionId, botId);
  }

  coordinatorBotForSession(sessionId: string | null | undefined): BotDetail | null {
    if (!sessionId) return null;
    const home = this.botByHomeSession(sessionId);
    if (home) return home;
    const mappedId = this.coordinatorSessionToBot.get(sessionId);
    if (mappedId) {
      const found = this.get(mappedId);
      if (found) return found;
    }
    const channelCtx = this.deps.channelContextForSession?.(sessionId);
    const channelId = typeof channelCtx?.channelId === 'string' ? channelCtx.channelId : null;
    if (channelId) {
      const bound = this.botByBoundChannel(channelId);
      if (bound) return bound;
    }
    return null;
  }

  isConnectorAllowedForSession(sessionId: string, connectorId: string): boolean {
    const ownerId = this.workerOwnerBySession.get(sessionId)?.botId;
    const bot = this.coordinatorBotForSession(sessionId) ?? (ownerId ? this.get(ownerId) : null);
    if (!bot) return true;
    return !bot.disabledConnectors.includes(connectorId);
  }

  onSessionReplyCompleted(sessionId: string, completedAt = Date.now()): boolean {
    if (!sessionId || !Number.isFinite(completedAt) || completedAt <= 0) return false;
    const bot = this.coordinatorBotForSession(sessionId);
    if (!bot) return false;

    const nextUpdatedAt = Math.max(bot.updatedAt || 0, Math.floor(completedAt));
    if (nextUpdatedAt !== bot.updatedAt) {
      this.writeBotFiles({
        ...this.toPlainRecord(bot),
        updatedAt: nextUpdatedAt,
      });
    }

    const isDirectBotChat = sessionId === bot.homeSessionId
      || Boolean(this.deps.channelContextForSession?.(sessionId));
    const promoteEnabled = isSidebarPromoteOnReplyEnabled(this.readKv(SIDEBAR_PROMOTE_ON_REPLY_KEY));
    let promoted = false;
    if (promoteEnabled && isDirectBotChat) {
      const currentOrder = this.list().order;
      if (currentOrder[0] !== bot.id) {
        const nextOrder = [bot.id, ...currentOrder.filter(id => id !== bot.id)];
        kvSet(BOTS_ORDER_KEY, JSON.stringify(nextOrder), this.deps.configRoot);
        promoted = true;
      }
    }
    this.notifyChanged();
    return promoted;
  }

  /**
   * Pure filesystem lookup used inside `SessionService.decorateSessionRows`
   * without opening a nested SQLite transaction.
   */
  resolveHomeSession(sessionId: string | null | undefined, cwd?: string | null): { botId: string } | null {
    if (!sessionId && !cwd) return null;
    const normalizedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim().replace(/[\\/]+$/, '') : null;
    for (const bot of this.readAllRecordsRaw()) {
      if (sessionId && bot.homeSessionId === sessionId) return { botId: bot.id };
      if (normalizedCwd && bot.botDir.replace(/[\\/]+$/, '') === normalizedCwd) return { botId: bot.id };
    }
    return null;
  }

  attributionForCaller(callerSessionId: string): { botId: string; botName: string; botTone: BotTone; botGlyph: BotGlyph } | null {
    const bot = this.coordinatorBotForSession(callerSessionId);
    if (!bot) return null;
    return {
      botId: bot.id,
      botName: bot.name,
      botTone: bot.tone,
      botGlyph: bot.glyph,
    };
  }

  async ensureHomeSession(botId: string): Promise<{ bot: BotDetail; sessionId: string }> {
    const existing = this.get(botId);
    if (!existing) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    if (existing.homeSessionId) {
      let reusable = true;
      if (this.deps.sessions.threadRow) {
        try {
          const row = await this.deps.sessions.threadRow(existing.homeSessionId);
          if (!row) {
            reusable = false;
          } else if (row.archived === true && this.deps.sessions.setArchived) {
            await this.deps.sessions.setArchived(existing.homeSessionId, false);
          }
        } catch {
          reusable = false;
        }
      }
      if (reusable) {
        this.ensureBotFolderScaffold(existing.botDir);
        if (!this.boundHomeWorkdirs.has(existing.homeSessionId)) {
          this.boundHomeWorkdirs.add(existing.homeSessionId);
          this.deps.bindSessionWorkdir?.(existing.homeSessionId, existing.botDir);
        }
        return { bot: existing, sessionId: existing.homeSessionId };
      }
    }
    const inflight = this.homeSessionCreations.get(botId);
    if (inflight) {
      const sessionId = await inflight;
      const refreshed = this.get(botId) ?? { ...existing, homeSessionId: sessionId };
      return { bot: refreshed, sessionId };
    }
    const createPromise = (async (): Promise<string> => {
      const current = this.get(botId);
      if (!current) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
      this.ensureBotFolderScaffold(current.botDir);
      const created = object(await this.deps.sessions.newSession({
        localWorkdir: current.botDir,
        title: current.name,
        hostMetadata: {
          threadSource: 'bot',
          botId: current.id,
          botRole: 'home',
        },
      }));
      const sessionId = string(created?.id);
      if (!sessionId) throw new IpcHandlerError('SESSION_START_FAILED', 'Failed to create Bot conversation');
      this.boundHomeWorkdirs.add(sessionId);
      this.deps.bindSessionWorkdir?.(sessionId, current.botDir);
      this.lookAround.armBot(botId);
      const latest = this.get(botId);
      if (latest) {
        this.writeBotFiles({
          ...this.toPlainRecord(latest),
          homeSessionId: sessionId,
          updatedAt: Date.now(),
        });
      }
      this.notifyChanged();
      if (created) this.deps.onHomeSessionCreated?.(created);
      return sessionId;
    })();
    this.homeSessionCreations.set(botId, createPromise);
    try {
      const sessionId = await createPromise;
      const updated = this.get(botId) ?? { ...existing, homeSessionId: sessionId };
      return { bot: updated, sessionId };
    } finally {
      this.homeSessionCreations.delete(botId);
    }
  }

  private releaseChannelsFromOtherBots(claimedChannels: string[], ownerBotId: string): void {
    if (claimedChannels.length === 0) return;
    const claimed = new Set(claimedChannels);
    for (const other of this.readAllRecordsRaw()) {
      if (other.id === ownerBotId) continue;
      if (!other.boundChannels.some(ch => claimed.has(ch))) continue;
      const nextChannels = other.boundChannels.filter(ch => !claimed.has(ch));
      this.writeBotFiles({
        ...this.toPlainRecord(other),
        boundChannels: nextChannels,
        updatedAt: Date.now(),
      });
      if (other.homeSessionId) this.deps.onSessionContextChanged?.(other.homeSessionId);
    }
  }

  async create(raw: Json): Promise<{ bot: BotDetail; snapshot: BotListSnapshot }> {
    const input = (object(raw) ?? {}) as Partial<BotCreateInput>;
    const current = this.list();
    if (current.bots.length >= MAX_BOTS) {
      throw new IpcHandlerError('LIMIT_EXCEEDED', `At most ${MAX_BOTS} Bots can be created`);
    }
    const isZh = this.isChineseLocale();
    const template = BOT_TEMPLATES.find(item => item.id === input.templateId) ?? null;
    const localeTemplate = template ? (isZh ? template.zh : template.en) : null;
    const rawName = typeof input.name === 'string' ? input.name.trim() : '';
    const name = (rawName || localeTemplate?.defaultName || (isZh ? '新建 Bot' : 'New Bot')).slice(0, 80);
    const glyph: BotGlyph = isBotGlyph(input.glyph) ? input.glyph : (template?.glyph ?? 'bot');
    const tone: BotTone = isBotTone(input.tone) ? input.tone : (template?.tone ?? 'cobalt');
    const description = (typeof input.description === 'string' ? input.description.trim() : (localeTemplate?.description ?? '')).slice(0, 280);
    const soulMarkdown = (typeof input.soulMarkdown === 'string' && input.soulMarkdown.trim()
      ? input.soulMarkdown
      : (localeTemplate?.soulMarkdown ?? '')).slice(0, MAX_SOUL_CHARS);
    const skills = input.skills !== undefined ? normalizeBotSkills(input.skills) : [...(template?.skills ?? [])];
    const autonomy: BotAutonomy = isBotAutonomy(input.autonomy) ? input.autonomy : (template?.autonomy ?? 'ask');
    const paused = input.paused === true;
    const boundChannels = normalizeBotIdArray(input.boundChannels, 16);
    const disabledConnectors = normalizeBotIdArray(input.disabledConnectors, 32);
    const decodedAvatar = typeof input.avatarDataUrl === 'string' && input.avatarDataUrl.trim()
      ? decodeValidatedBotAvatar(input.avatarDataUrl)
      : null;

    const id = `bot-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.releaseChannelsFromOtherBots(boundChannels, id);
    const avatarFile = decodedAvatar ? this.writeAvatarFiles(id, decodedAvatar) : null;
    const record: BotRecord = {
      id,
      name,
      glyph,
      tone,
      ...(avatarFile ? { avatarFile } : {}),
      description,
      skills,
      autonomy,
      paused,
      boundChannels,
      disabledConnectors,
      lookAround: patchBotLookAround({ ...DEFAULT_BOT_LOOK_AROUND, since: now }, input.lookAround, now),
      homeSessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.writeBotFiles(record, soulMarkdown);
    const nextOrder = [...current.order.filter(item => item !== id), id];
    kvSet(BOTS_ORDER_KEY, JSON.stringify(nextOrder), this.deps.configRoot);
    kvSet(BOTS_SEEDED_KEY, '1', this.deps.configRoot);

    const ensured = await this.ensureHomeSession(id);
    const snapshot = this.list();
    this.notifyChanged(snapshot);
    return { bot: ensured.bot, snapshot };
  }

  async update(raw: Json): Promise<{ bot: BotDetail; snapshot: BotListSnapshot }> {
    const input = (object(raw) ?? {}) as Partial<BotUpdateInput>;
    const botId = typeof input.id === 'string' ? input.id.trim() : '';
    const existing = this.get(botId);
    if (!existing) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');

    const avatarMutation: 'keep' | 'clear' | { filename: BotAvatarFilename; mime: BotAvatarMime; bytes: Buffer } =
      input.avatarDataUrl === undefined
        ? 'keep'
        : input.avatarDataUrl === null || (typeof input.avatarDataUrl === 'string' && !input.avatarDataUrl.trim())
          ? 'clear'
          : decodeValidatedBotAvatar(input.avatarDataUrl);

    const nextName = typeof input.name === 'string' && input.name.trim()
      ? input.name.trim().slice(0, 80)
      : existing.name;
    const nextBoundChannels = input.boundChannels !== undefined
      ? normalizeBotIdArray(input.boundChannels, 16)
      : existing.boundChannels;
    const nextDisabledConnectors = input.disabledConnectors !== undefined
      ? normalizeBotIdArray(input.disabledConnectors, 32)
      : existing.disabledConnectors;

    if (input.boundChannels !== undefined) {
      this.releaseChannelsFromOtherBots(nextBoundChannels, existing.id);
    }

    const nextAvatarFile: BotAvatarFilename | null = avatarMutation === 'keep'
      ? (existing.avatarFile ?? null)
      : avatarMutation === 'clear'
        ? this.writeAvatarFiles(existing.id, null)
        : this.writeAvatarFiles(existing.id, avatarMutation);

    const now = this.deps.now ? this.deps.now() : Date.now();
    const nextPaused = typeof input.paused === 'boolean' ? input.paused : existing.paused;
    const nextLookAround = input.lookAround !== undefined
      ? patchBotLookAround(existing.lookAround, input.lookAround, now)
      : existing.lookAround;
    const nextGlyph = isBotGlyph(input.glyph) ? input.glyph : existing.glyph;
    const nextTone = isBotTone(input.tone) ? input.tone : existing.tone;
    const nextDescription = typeof input.description === 'string' ? input.description.trim().slice(0, 280) : existing.description;

    const record: BotRecord = {
      id: existing.id,
      name: nextName,
      glyph: nextGlyph,
      tone: nextTone,
      ...(nextAvatarFile ? { avatarFile: nextAvatarFile } : {}),
      description: nextDescription,
      skills: input.skills !== undefined ? normalizeBotSkills(input.skills) : existing.skills,
      autonomy: isBotAutonomy(input.autonomy) ? input.autonomy : existing.autonomy,
      paused: nextPaused,
      boundChannels: nextBoundChannels,
      disabledConnectors: nextDisabledConnectors,
      lookAround: nextLookAround,
      homeSessionId: existing.homeSessionId,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
    const nextSoul = typeof input.soulMarkdown === 'string'
      ? input.soulMarkdown.slice(0, MAX_SOUL_CHARS)
      : undefined;
    this.writeBotFiles(record, nextSoul);

    if (nextPaused && !existing.paused) {
      await this.lookAround.stopLook(existing.id).catch(() => {});
    }

    if (nextName !== existing.name && existing.homeSessionId) {
      await this.deps.sessions.rename(existing.homeSessionId, nextName).catch(error => {
        this.deps.log?.(`failed renaming bot home session ${existing.homeSessionId}: ${String(error)}`);
      });
    }

    if (existing.homeSessionId) {
      this.deps.onSessionContextChanged?.(existing.homeSessionId);
      if (input.disabledConnectors !== undefined) {
        await this.deps.onBotConnectorsChanged?.(existing.homeSessionId);
      }
    }

    const updated = this.get(botId)!;
    const snapshot = this.list();
    this.notifyChanged(snapshot);
    if (
      nextName !== existing.name
      || nextGlyph !== existing.glyph
      || nextTone !== existing.tone
      || nextAvatarFile !== (existing.avatarFile ?? null)
      || avatarMutation !== 'keep'
      || nextDescription !== existing.description
      || nextPaused !== existing.paused
    ) {
      this.groups.notifyBotProfileChanged(existing.id);
    }
    return { bot: updated, snapshot };
  }

  async delete(raw: Json): Promise<BotListSnapshot> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const existing = this.get(botId);
    if (!existing) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');

    this.lookAround.deleteBotState(botId);
    this.avatarDataCache.delete(botId);
    await this.groups.removeBotFromAllGroups(botId);

    const currentOrder = parseOrder(this.readKv(BOTS_ORDER_KEY));
    kvSet(BOTS_ORDER_KEY, JSON.stringify(currentOrder.filter(item => item !== botId)), this.deps.configRoot);
    kvSet(BOTS_SEEDED_KEY, '1', this.deps.configRoot);

    rmSync(existing.botDir, { recursive: true, force: true });
    rmSync(resolve(this.engineProjectMemoryPath(existing.botDir), '..'), { recursive: true, force: true });
    this.workerDigestsByBot.delete(botId);
    if (existing.homeSessionId && this.deps.sessions.retireSession) {
      await this.deps.sessions.retireSession(existing.homeSessionId).catch(error => {
        this.deps.log?.(`failed retiring deleted bot session ${existing.homeSessionId}: ${String(error)}`);
      });
    }
    const snapshot = this.list();
    this.notifyChanged(snapshot);
    return snapshot;
  }

  reorder(raw: Json): BotListSnapshot {
    const payload = object(raw) ?? {};
    if (!Array.isArray(payload.order)) {
      throw new IpcHandlerError('INVALID_ARGUMENT', 'order must be an array of Bot IDs');
    }
    const current = this.list();
    const validIds = new Set(current.bots.map(bot => bot.id));
    const seen = new Set<string>();
    const nextOrder: string[] = [];
    for (const item of payload.order) {
      if (typeof item === 'string' && validIds.has(item) && !seen.has(item)) {
        seen.add(item);
        nextOrder.push(item);
      }
    }
    for (const bot of current.bots) {
      if (!seen.has(bot.id)) nextOrder.push(bot.id);
    }
    kvSet(BOTS_ORDER_KEY, JSON.stringify(nextOrder), this.deps.configRoot);
    const snapshot = this.list();
    this.notifyChanged(snapshot);
    return snapshot;
  }

  private readUnifiedMemoryMarkdown(bot: BotDetail): string {
    const localFile = this.localMemoryPath(bot.botDir);
    const engineFile = this.engineProjectMemoryPath(bot.botDir);
    const localExists = existsSync(localFile);
    const engineExists = existsSync(engineFile);
    if (localExists && engineExists) {
      try {
        const localStat = statSync(localFile);
        const engineStat = statSync(engineFile);
        if (engineStat.mtimeMs > localStat.mtimeMs + 50) {
          const text = readFileSync(engineFile, 'utf8');
          atomicWriteUtf8(localFile, text);
          return text;
        }
      } catch {
        // Fall through to local read.
      }
    }
    if (localExists) {
      const localText = readFileSync(localFile, 'utf8');
      if (localText.trim() || !engineExists) return localText;
    }
    if (engineExists) {
      const engineText = readFileSync(engineFile, 'utf8');
      if (engineText) atomicWriteUtf8(localFile, engineText);
      return engineText;
    }
    return '';
  }

  readMemory(raw: Json): BotMemorySnapshot {
    const payload = object(raw) ?? {};
    const botId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const memoryMarkdown = this.readUnifiedMemoryMarkdown(bot);
    return {
      botId: bot.id,
      soulMarkdown: bot.soulMarkdown,
      memoryMarkdown,
      soulPath: this.soulPath(bot.id),
      memoryPath: bot.memoryPath,
    };
  }

  writeMemory(raw: Json): BotMemorySnapshot {
    const payload = object(raw) ?? {};
    const botId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    if (typeof payload.memoryMarkdown === 'string') {
      const text = payload.memoryMarkdown.slice(0, MAX_MEMORY_CHARS).replace(/\r\n/g, '\n');
      const formatted = text.endsWith('\n') || !text ? text : `${text}\n`;
      atomicWriteUtf8(this.localMemoryPath(bot.botDir), formatted);
      atomicWriteUtf8(this.engineProjectMemoryPath(bot.botDir), formatted);
    }
    if (typeof payload.soulMarkdown === 'string') {
      const text = payload.soulMarkdown.slice(0, MAX_SOUL_CHARS).replace(/\r\n/g, '\n');
      atomicWriteUtf8(this.soulPath(bot.id), `${text.trimEnd()}\n`);
    }
    if (bot.homeSessionId) this.deps.onSessionContextChanged?.(bot.homeSessionId);
    this.notifyChanged();
    return this.readMemory({ id: bot.id });
  }

  onWorkspaceFileChanged(sessionId: string): void {
    const bot = this.coordinatorBotForSession(sessionId);
    if (!bot) return;
    const localFile = this.localMemoryPath(bot.botDir);
    if (existsSync(localFile)) {
      try {
        const text = readFileSync(localFile, 'utf8');
        const engineFile = this.engineProjectMemoryPath(bot.botDir);
        const existingEngine = existsSync(engineFile) ? readFileSync(engineFile, 'utf8') : '';
        if (existingEngine !== text) {
          atomicWriteUtf8(engineFile, text);
          this.deps.onSessionContextChanged?.(sessionId);
        }
      } catch {
        // Ignore transient write races.
      }
    }
    this.notifyChanged();
  }

  listItems(botId: string): BotItem[] {
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const file = this.itemsPath(bot.id);
    if (!existsSync(file)) return [];
    const items = parseStoredItems(bot.id, readFileSync(file, 'utf8'));
    const rank: Record<BotItemStatus, number> = {
      needs_you: 0,
      working: 1,
      waiting: 2,
      planned: 3,
      done: 4,
      canceled: 5,
    };
    return items.sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAt - a.updatedAt);
  }

  private saveItems(botId: string, items: BotItem[]): void {
    atomicWriteUtf8(this.itemsPath(botId), `${JSON.stringify({ version: 1, items }, null, 2)}\n`);
  }

  upsertItem(raw: Json): { item: BotItem; items: BotItem[] } {
    const payload = (object(raw) ?? {}) as Partial<BotItemUpsertInput>;
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');

    const current = this.listItems(bot.id);
    const now = Date.now();
    const existingId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : '';
    const existing = existingId ? current.find(item => item.id === existingId) ?? null : null;

    const title = typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim().slice(0, 200)
      : (existing?.title ?? '');
    if (!title) {
      throw new IpcHandlerError('INVALID_ARGUMENT', 'Item title is required');
    }

    const nextStatus: BotItemStatus = isBotItemStatus(payload.status)
      ? payload.status
      : (existing?.status ?? 'working');
    const nextSummary = typeof payload.summary === 'string'
      ? payload.summary.trim().slice(0, 2000)
      : (existing?.summary ?? '');
    const nextQuestion = payload.question === null
      ? null
      : typeof payload.question === 'string'
        ? (payload.question.trim().slice(0, 1000) || null)
        : (nextStatus === 'needs_you' ? (existing?.question ?? null) : null);
    const nextSnoozedUntil = payload.snoozedUntil === null
      ? null
      : typeof payload.snoozedUntil === 'number' && Number.isFinite(payload.snoozedUntil)
        ? payload.snoozedUntil
        : (nextStatus === 'needs_you' ? (existing?.snoozedUntil ?? null) : null);
    const nextLinkedSessions = payload.linkedSessionIds !== undefined
      ? normalizeBotIdArray(payload.linkedSessionIds, 32)
      : (existing?.linkedSessionIds ?? []);
    const nextLinkedAutomations = payload.linkedAutomationIds !== undefined
      ? normalizeBotIdArray(payload.linkedAutomationIds, 32)
      : (existing?.linkedAutomationIds ?? []);

    const notes = [...(existing?.notes ?? [])];
    if (typeof payload.note === 'string' && payload.note.trim()) {
      const role = payload.noteRole === 'user' || payload.noteRole === 'bot' || payload.noteRole === 'system'
        ? payload.noteRole
        : 'user';
      notes.push({
        id: randomUUID(),
        role,
        text: payload.note.trim().slice(0, 2000),
        at: now,
      });
    }

    const updatedItem: BotItem = {
      id: existing?.id ?? `item-${now.toString(36)}-${randomUUID().slice(0, 6)}`,
      botId: bot.id,
      title,
      summary: nextSummary,
      status: nextStatus,
      question: nextQuestion,
      snoozedUntil: nextSnoozedUntil,
      linkedSessionIds: nextLinkedSessions,
      linkedAutomationIds: nextLinkedAutomations,
      notes: notes.slice(-MAX_ITEM_NOTES),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const nextList = [
      updatedItem,
      ...current.filter(item => item.id !== updatedItem.id),
    ].slice(0, MAX_ITEMS_PER_BOT);
    this.saveItems(bot.id, nextList);
    if (bot.homeSessionId) this.deps.onSessionContextChanged?.(bot.homeSessionId);
    this.notifyChanged();
    return { item: updatedItem, items: this.listItems(bot.id) };
  }

  deleteItem(raw: Json): { items: BotItem[] } {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    const itemId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    const next = this.listItems(bot.id).filter(item => item.id !== itemId);
    this.saveItems(bot.id, next);
    if (bot.homeSessionId) this.deps.onSessionContextChanged?.(bot.homeSessionId);
    this.notifyChanged();
    return { items: next };
  }

  recordDispatchedThread(botId: string, info: { threadId: string; title?: string; workdir?: string; prompt: string }): void {
    const bot = this.get(botId);
    if (!bot || !info.threadId) return;
    const derivedTitle = (typeof info.title === 'string' && info.title.trim())
      ? info.title.trim().slice(0, 160)
      : info.prompt.trim().split('\n')[0]!.slice(0, 120) || info.threadId;
    this.workerOwnerBySession.set(info.threadId, { botId: bot.id, title: derivedTitle });

    const items = this.listItems(bot.id);
    if (items.some(item => item.linkedSessionIds.includes(info.threadId))) return;
    const projectTag = info.workdir ? basename(info.workdir) : '';
    this.upsertItem({
      botId: bot.id,
      title: derivedTitle,
      summary: projectTag ? `${projectTag} · ${info.prompt.trim().slice(0, 200)}` : info.prompt.trim().slice(0, 200),
      status: 'working',
      linkedSessionIds: [info.threadId],
      note: projectTag ? `Dispatched conversation in ${projectTag}` : 'Dispatched task conversation',
      noteRole: 'system',
    });
  }

  observeChatEvents(events: Json[]): void {
    this.lookAround.observeChatEvents(events);
    this.groups.observeChatEvents(events);
    for (const raw of events) {
      const ev = object(raw);
      const sessionId = typeof ev?.sessionId === 'string' ? ev.sessionId : '';
      const type = typeof ev?.type === 'string' ? ev.type : '';
      if (!sessionId || !type) continue;

      if (type === 'workspace:changed') {
        this.onWorkspaceFileChanged(sessionId);
        continue;
      }

      if (type === 'done') {
        const homeBot = this.botByHomeSession(sessionId);
        if (homeBot) {
          this.onWorkspaceFileChanged(sessionId);
          continue;
        }
      }

      const owner = this.workerOwnerBySession.get(sessionId);
      if (!owner) continue;
      if (type !== 'done' && !(type === 'api_error' && ev?.terminal === true)) continue;

      const failed = type === 'api_error';
      const detail = failed
        ? (typeof ev?.error === 'string' && ev.error.trim() ? ev.error.trim().slice(0, 240) : 'Worker conversation failed')
        : 'Worker turn completed';
      const list = this.workerDigestsByBot.get(owner.botId) ?? [];
      list.unshift({
        sessionId,
        title: owner.title,
        outcome: failed ? 'failed' : 'done',
        detail,
        at: Date.now(),
      });
      this.workerDigestsByBot.set(owner.botId, list.slice(0, 12));

      const bot = this.get(owner.botId);
      if (!bot) continue;
      const items = this.listItems(bot.id);
      const linked = items.find(item => item.linkedSessionIds.includes(sessionId));
      if (linked && (linked.status === 'working' || linked.status === 'waiting')) {
        this.upsertItem({
          botId: bot.id,
          id: linked.id,
          status: failed ? 'needs_you' : 'done',
          ...(failed ? { question: detail } : {}),
          note: detail,
          noteRole: 'system',
        });
      } else {
        if (bot.homeSessionId) this.deps.onSessionContextChanged?.(bot.homeSessionId);
        this.notifyChanged();
      }
    }
  }

  onAutomationRunSettled(botId: string, outcome: { taskId: string; taskName: string; sessionId: string; status: 'success' | 'failed' | 'stopped'; error: string | null }): void {
    const bot = this.get(botId);
    if (!bot) return;
    if (outcome.sessionId) this.coordinatorSessionToBot.delete(outcome.sessionId);
    if (outcome.status === 'failed' && outcome.error) {
      const existing = this.listItems(bot.id).find(
        item => item.linkedAutomationIds.includes(outcome.taskId) && item.status !== 'done' && item.status !== 'canceled',
      );
      this.upsertItem({
        botId: bot.id,
        ...(existing ? { id: existing.id } : {}),
        title: `${outcome.taskName}`,
        summary: outcome.error.slice(0, 400),
        status: 'needs_you',
        question: outcome.error.slice(0, 300),
        linkedAutomationIds: [outcome.taskId],
        ...(outcome.sessionId ? { linkedSessionIds: [outcome.sessionId] } : {}),
        note: `Scheduled run failed: ${outcome.error.slice(0, 240)}`,
        noteRole: 'system',
      });
      return;
    }
    if (outcome.status === 'success') {
      const recovered = this.listItems(bot.id).find(
        item => item.linkedAutomationIds.includes(outcome.taskId) && item.status === 'needs_you',
      );
      if (recovered) {
        this.upsertItem({
          botId: bot.id,
          id: recovered.id,
          status: 'done',
          question: null,
          note: 'Scheduled run succeeded.',
          noteRole: 'system',
        });
        return;
      }
    }
    if (bot.homeSessionId) this.deps.onSessionContextChanged?.(bot.homeSessionId);
    this.notifyChanged();
  }

  async setConnectorForBot(raw: Json): Promise<{ bot: BotDetail; activity: BotActivitySnapshot }> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    const connectorId = typeof payload.connectorId === 'string' ? payload.connectorId.trim() : '';
    const enabled = payload.enabled === true;
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');
    if (!connectorId) throw new IpcHandlerError('INVALID_ARGUMENT', 'connectorId is required');

    if (enabled && this.deps.connectors) {
      const all = await this.deps.connectors.list().catch(() => []);
      const target = all.find(c => string(c.id) === connectorId);
      if (target && target.enabled !== true && target.availableOnThisPlatform !== false && target.runtimeAvailable !== false) {
        await this.deps.connectors.toggle({ id: connectorId, enabled: true }).catch(error => {
          this.deps.log?.(`failed enabling connector ${connectorId}: ${String(error)}`);
        });
      }
    }

    const nextDisabled = enabled
      ? bot.disabledConnectors.filter(id => id !== connectorId)
      : [...new Set([...bot.disabledConnectors, connectorId])];
    const updated = await this.update({ id: bot.id, disabledConnectors: nextDisabled });
    const activity = await this.activity({ id: bot.id });
    return { bot: updated.bot, activity };
  }

  async activity(raw: Json): Promise<BotActivitySnapshot> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const bot = this.get(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', 'Bot not found');

    const items = this.listItems(bot.id);
    const allBots = this.list().bots;

    const automations: BotAutomationSummary[] = [];
    if (this.deps.cronStore) {
      const status = this.deps.cronRuntime?.status() ?? {};
      const runningSet = new Set(Array.isArray(status.running) ? status.running.map(String) : []);
      const nextRuns = object(status.nextRuns) ?? {};
      const tasks = this.deps.cronStore.listTasks().filter(t => string(t.botId) === bot.id);
      for (const task of tasks) {
        const taskId = string(task.id);
        const runs = this.deps.cronStore.listRuns({ taskId, limit: 1 });
        const latest = runs[0] ? object(runs[0]) : null;
        const lastRun: BotAutomationRunInfo | null = latest ? {
          id: Number(latest.id ?? 0),
          sessionId: string(latest.sessionId),
          startedAt: Number(latest.startedAt ?? 0),
          finishedAt: typeof latest.finishedAt === 'number' ? latest.finishedAt : null,
          durationMs: typeof latest.durationMs === 'number' ? latest.durationMs : null,
          status: string(latest.status),
          error: typeof latest.error === 'string' && latest.error ? latest.error : null,
          triggerType: string(latest.triggerType),
        } : null;
        const rawNext = nextRuns[taskId];
        automations.push({
          id: taskId,
          name: string(task.name) || taskId,
          schedule: string(task.schedule),
          scheduleLabel: cronToolScheduleLabel(string(task.schedule)),
          prompt: string(task.prompt),
          enabled: task.enabled === true,
          workdir: typeof task.workdir === 'string' && task.workdir ? task.workdir : null,
          nextRunAt: typeof rawNext === 'number' && Number.isFinite(rawNext) ? rawNext : null,
          running: runningSet.has(taskId),
          lastRun,
          updatedAt: Number(task.updatedAt ?? 0),
        });
      }
      automations.sort((a, b) => {
        const aFailed = a.lastRun?.status === 'failed' ? 0 : 1;
        const bFailed = b.lastRun?.status === 'failed' ? 0 : 1;
        if (aFailed !== bFailed) return aFailed - bFailed;
        if (a.running !== b.running) return a.running ? -1 : 1;
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        const aNext = a.nextRunAt ?? Number.MAX_SAFE_INTEGER;
        const bNext = b.nextRunAt ?? Number.MAX_SAFE_INTEGER;
        return aNext - bNext || b.updatedAt - a.updatedAt;
      });
    }

    const channels: BotChannelSummary[] = [];
    const rawChannels = this.deps.channels?.() ?? [];
    const channelNameById = new Map<string, string>();
    for (const rawCh of rawChannels) {
      const ch = object(rawCh);
      const id = string(ch?.id);
      if (!id) continue;
      const name = string(ch?.name) || id;
      channelNameById.set(id, name);
      const creds = object(ch?.credentials) ?? {};
      const status = object(ch?.status) ?? {};
      const configured = Object.keys(creds).length > 0 || ch?.enabled === true;
      const owner = allBots.find(candidate => candidate.boundChannels.includes(id)) ?? null;
      channels.push({
        id,
        name,
        available: ch?.available !== false,
        configured,
        enabled: ch?.enabled === true,
        connected: ch?.connected === true,
        boundBotId: owner?.id ?? null,
        boundBotName: owner?.name ?? null,
        error: typeof status.lastError === 'string' && status.lastError
          ? status.lastError
          : (typeof status.error === 'string' && status.error ? status.error : null),
      });
    }

    const connectors: BotSystemConnectorSummary[] = [];
    if (this.deps.connectors) {
      const list = await this.deps.connectors.list().catch(() => []);
      for (const entry of list) {
        const id = string(entry.id);
        if (!id) continue;
        const available = entry.availableOnThisPlatform !== false && entry.runtimeAvailable !== false;
        const globallyEnabled = entry.enabled === true;
        const tools = Array.isArray(entry.tools) ? entry.tools : [];
        const permission = object(entry.permission);
        connectors.push({
          id,
          title: string(entry.title ?? entry.name) || id,
          description: string(entry.description),
          available,
          globallyEnabled,
          enabledForBot: globallyEnabled && !bot.disabledConnectors.includes(id),
          toolCount: tools.length,
          permissionState: typeof permission?.state === 'string' ? permission.state : null,
        });
      }
    }

    const channelSessions: BotChannelSessionSummary[] = [];
    if (this.deps.sessions.listSessions) {
      const rawSessions = await this.deps.sessions.listSessions({ includeArchived: false }).catch(() => null);
      const rows = Array.isArray(object(rawSessions)?.sessions)
        ? (object(rawSessions)!.sessions as Json[])
        : (Array.isArray(rawSessions) ? rawSessions : []);
      for (const rawRow of rows) {
        const row = object(rawRow);
        if (!row || row.threadSource !== 'channel') continue;
        const chMeta = object(row.channel) ?? {};
        const channelId = string(chMeta.channelId);
        const belongs = row.initiatedByBotId === bot.id
          || chMeta.botId === bot.id
          || (channelId && bot.boundChannels.includes(channelId));
        if (!belongs) continue;
        channelSessions.push({
          id: string(row.id),
          title: string(row.title) || channelId,
          channelId,
          channelName: channelNameById.get(channelId) ?? (channelId || 'Channel'),
          updatedAt: Number(row.updatedAt ?? row.createdAt ?? 0),
        });
      }
      channelSessions.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    return {
      botId: bot.id,
      paused: bot.paused,
      items,
      automations,
      channels,
      connectors,
      channelSessions: channelSessions.slice(0, 40),
      upNext: this.lookAround.snapshotForBot(bot),
    };
  }

  async lookNow(raw: Json): Promise<BotUpNextSnapshot> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : (typeof payload.id === 'string' ? payload.id.trim() : '');
    return this.lookAround.lookNow(botId);
  }

  async stopLook(raw: Json): Promise<BotUpNextSnapshot> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : (typeof payload.id === 'string' ? payload.id.trim() : '');
    return this.lookAround.stopLook(botId);
  }

  markUpNextSeen(raw: Json): BotUpNextSnapshot {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : (typeof payload.id === 'string' ? payload.id.trim() : '');
    return this.lookAround.markSeen(botId);
  }

  dismissSuggestion(raw: Json): BotUpNextSnapshot {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    const suggestionId = typeof payload.suggestionId === 'string' ? payload.suggestionId.trim() : '';
    return this.lookAround.dismissSuggestion(botId, suggestionId);
  }

  async startSuggestion(raw: Json): Promise<{ suggestion: BotSuggestion; sessionId: string; sent: boolean; upNext: BotUpNextSnapshot }> {
    const payload = object(raw) ?? {};
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    const suggestionId = typeof payload.suggestionId === 'string' ? payload.suggestionId.trim() : '';
    const sendImmediately = payload.sendImmediately !== false;
    return this.lookAround.startSuggestion(botId, suggestionId, { sendImmediately });
  }

  listGroups(): BotGroupListSnapshot {
    return this.groups.list();
  }

  getGroupRoom(raw: Json): BotGroupRoomDetail {
    return this.groups.getRoom(raw);
  }

  createGroup(raw: Json): Promise<{ group: BotGroupSummary; snapshot: BotGroupListSnapshot }> {
    return this.groups.create(raw);
  }

  updateGroup(raw: Json): Promise<{ group: BotGroupSummary; snapshot: BotGroupListSnapshot }> {
    return this.groups.update(raw);
  }

  deleteGroup(raw: Json): Promise<BotGroupListSnapshot> {
    return this.groups.delete(raw);
  }

  reorderGroups(raw: Json): BotGroupListSnapshot {
    return this.groups.reorder(raw);
  }

  markGroupRead(raw: Json): BotGroupListSnapshot {
    return this.groups.markRead(raw);
  }

  sendGroupMessage(raw: Json) {
    return this.groups.sendMessage(raw);
  }

  stopGroup(raw: Json) {
    return this.groups.stop(raw);
  }

  executeSuggestTool(rawArgs: Json, callerSessionId: string, check: () => void): Json {
    return this.lookAround.executeSuggestTool(rawArgs, callerSessionId, check);
  }

  private readExtraMemoryFilesSummary(botDir: string): string {
    const memSubdir = join(botDir, 'memory');
    if (!existsSync(memSubdir)) return '';
    try {
      const files = readdirSync(memSubdir)
        .filter(name => name.endsWith('.md') && !name.startsWith('.'))
        .sort()
        .slice(0, 12);
      if (files.length === 0) return '';
      const chunks: string[] = [];
      for (const file of files) {
        const full = join(memSubdir, file);
        const content = readFileSync(full, 'utf8').trim().slice(0, 1500);
        if (content) chunks.push(`#### memory/${file}\n${content}`);
      }
      return chunks.length ? `### Topic Memory Notes\n${chunks.join('\n\n')}` : '';
    } catch {
      return '';
    }
  }

  contextNoteForSession(rendererId: string | undefined): string {
    if (!rendererId) return '';
    const bot = this.coordinatorBotForSession(rendererId);
    if (!bot) return '';
    const peers = this.list().bots.filter(peer => peer.id !== bot.id).slice(0, 40);
    const peerLines = peers.length
      ? [
          '### Peer Bots on This Computer',
          'Every Bot is a flat peer — there is no hierarchy. You can hand off a focused request to one specialist peer with `send_message_to_bot`:',
          ...peers.map(peer => `- \`${peer.id}\` (${peer.name})${peer.paused ? ' [paused]' : ''}${peer.description ? `: ${peer.description}` : ''}`),
          'Ask the user before fanning out to multiple peer Bots at once. When receiving a status-only FYI from a peer Bot, do not send an automatic acknowledgment loop.',
        ].join('\n')
      : '';
    const skillsLine = bot.skills.length
      ? `Preferred skills for your role: ${bot.skills.map(skill => `\`${skill}\``).join(', ')}. Load a skill with \`skill\` when a task calls for it.`
      : '';
    const autonomyLine = bot.autonomy === 'auto'
      ? 'Autonomy preference: act directly within authorized workspace boundaries and report concise outcomes.'
      : 'Autonomy preference: confirm with the user before destructive, irreversible, or externally visible actions.';

    const memoryText = this.readUnifiedMemoryMarkdown(bot).trim().slice(0, 12_000);
    const memoryBlock = memoryText
      ? `<bot-memory path="${bot.memoryPath}">\n${memoryText}\n</bot-memory>`
      : '';
    const topicMemoryBlock = this.readExtraMemoryFilesSummary(bot.botDir);

    const activeItems = this.listItems(bot.id).filter(item => item.status !== 'done' && item.status !== 'canceled').slice(0, 16);
    const itemsBlock = activeItems.length
      ? [
          '### Active Tracked Items (`bot_manage_item`)',
          ...activeItems.map(item => {
            const latestNote = item.notes[item.notes.length - 1];
            const noteSuffix = latestNote ? ` — latest (${latestNote.role}): ${latestNote.text.slice(0, 160)}` : '';
            const qSuffix = item.question ? ` [question: ${item.question}]` : '';
            return `- [${item.status}] \`${item.id}\` ${item.title}${qSuffix}${noteSuffix}`;
          }),
        ].join('\n')
      : '';

    const digests = this.workerDigestsByBot.get(bot.id) ?? [];
    const digestsBlock = digests.length
      ? [
          '### Recent Dispatched Conversation Updates',
          ...digests.slice(0, 6).map(d => `- \`${d.sessionId}\` (${d.title}): ${d.outcome} — ${d.detail}`),
        ].join('\n')
      : '';

    return [
      `## Bot Coordinator Profile: ${bot.name} (\`${bot.id}\`)`,
      bot.description ? `Summary: ${bot.description}` : '',
      `Your Bot home folder is \`${bot.botDir}\` (contains \`SOUL.md\`, \`MEMORY.md\`, \`memory/\`, and \`items.json\`).`,
      bot.soulMarkdown.trim() ? `<bot-instructions>\n${bot.soulMarkdown.trim()}\n</bot-instructions>` : '',
      memoryBlock,
      topicMemoryBlock,
      skillsLine,
      autonomyLine,
      [
        '### Cross-Project Task Coordination',
        '- Keep turns in this coordinator conversation fast, clear, and non-blocking so the user can chat with you anytime.',
        '- You have unrestricted access to coordinate across all saved projects and regular conversations on this computer: call `list_projects` to inspect available repositories, and use `create_thread` (with a clear `title`; prefer `environment: { type: "worktree" }` for parallel code changes on Git repositories) or `send_message_to_thread` to dispatch substantive coding, media production, or multi-step work.',
        '- After calling `create_thread`, include `::created-thread{threadId="..."}` on its own line in your response so the user gets an interactive task card that jumps straight to that conversation in Chats, then end your turn without polling.',
        '- Use `bot_manage_item` to track multi-step items, attach `linkedSessionIds`, or raise genuine blockers (`status: "needs_you"` with `question`) in your right-hand panel.',
      ].join('\n'),
      itemsBlock,
      digestsBlock,
      peerLines,
    ].filter(Boolean).join('\n\n');
  }

  botReferenceContextBlock(references: readonly BotReference[], callerSessionId: string): string {
    if (!references.length) return '';
    const callerBot = this.coordinatorBotForSession(callerSessionId);
    const lines: string[] = [];
    for (const reference of references) {
      const target = this.get(reference.id);
      if (!target) continue;
      if (callerBot?.id === target.id || target.homeSessionId === callerSessionId) {
        lines.push(`- "${target.name}" (klaus:bot/${target.id}): this Bot conversation.`);
        continue;
      }
      if (target.paused) {
        lines.push(`- "${target.name}" (klaus:bot/${target.id}): peer Bot on this computer [currently paused by the user — do not call send_message_to_bot until resumed].`);
        continue;
      }
      const desc = target.description ? ` (${target.description})` : '';
      const replyHint = target.homeSessionId
        ? ` If you need its completed reply, use wait_threads and read_thread with threadId "${target.homeSessionId}".`
        : '';
      lines.push(
        `- "${target.name}" (klaus:bot/${target.id}): peer Bot on this computer${desc}. `
        + `Use send_message_to_bot with botId "${target.id}" to hand off work or message it.${replyHint}`,
      );
    }
    if (lines.length === 0) return '';
    return ['Bots named in this message:', ...lines].join('\n');
  }

  async executeManageItemTool(rawArgs: Json, callerSessionId: string, check: () => void): Promise<Json> {
    check();
    const bot = this.coordinatorBotForSession(callerSessionId);
    if (!bot) {
      return toolText('bot_manage_item is only available inside a Bot coordinator conversation.', false);
    }
    const args = object(rawArgs) ?? {};
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action === 'list') {
      const items = this.listItems(bot.id);
      return toolText(JSON.stringify({ ok: true, botId: bot.id, items }));
    }
    if (action === 'delete') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) return toolText('id is required for action="delete".', false);
      const res = this.deleteItem({ botId: bot.id, id });
      return toolText(JSON.stringify({ ok: true, deletedId: id, remaining: res.items.length }));
    }
    if (action === 'upsert') {
      try {
        const res = this.upsertItem({
          botId: bot.id,
          ...(typeof args.id === 'string' ? { id: args.id } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
          ...(typeof args.status === 'string' ? { status: args.status } : {}),
          ...(typeof args.question === 'string' ? { question: args.question } : {}),
          ...(Array.isArray(args.linkedSessionIds) ? { linkedSessionIds: args.linkedSessionIds } : {}),
          ...(Array.isArray(args.linkedAutomationIds) ? { linkedAutomationIds: args.linkedAutomationIds } : {}),
          ...(typeof args.note === 'string' ? { note: args.note, noteRole: 'bot' } : {}),
        });
        return toolText(JSON.stringify({ ok: true, item: res.item }));
      } catch (error) {
        return toolText(error instanceof Error ? error.message : String(error), false);
      }
    }
    return toolText('Unsupported action. Expected list, upsert, or delete.', false);
  }

  async executeSendMessageToBot(rawArgs: Json, callerSessionId: string, check: () => void): Promise<Json> {
    check();
    const args = object(rawArgs);
    const targetBotId = typeof args?.botId === 'string' ? args.botId.trim() : '';
    const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
    if (!targetBotId || !prompt) {
      return toolText('Both botId and prompt are required.', false);
    }
    const targetBot = this.get(targetBotId);
    if (!targetBot) {
      const available = this.list().bots.map(item => `${item.id} (${item.name})`).join(', ');
      return toolText(`Unknown botId "${targetBotId}". Available Bots: ${available || 'none'}.`, false);
    }
    const callerBot = this.coordinatorBotForSession(callerSessionId);
    if (callerBot?.id === targetBot.id || targetBot.homeSessionId === callerSessionId) {
      return toolText('A Bot cannot call send_message_to_bot on itself.', false);
    }
    if (targetBot.paused) {
      return toolText(JSON.stringify({
        ok: false,
        paused: true,
        botId: targetBot.id,
        botName: targetBot.name,
        error: `${targetBot.name} is currently paused by the user and cannot accept automatic peer wakeups.`,
      }), false);
    }
    const { sessionId: targetSessionId } = await this.ensureHomeSession(targetBot.id);
    check();
    const header = callerBot
      ? `[Peer Bot request from ${callerBot.name} (${callerBot.id})]\n${prompt}`
      : prompt;
    const delivered = await this.deps.sessions.deliverDelegation(targetSessionId, {
      text: encodeDelegationEnvelope(header, callerSessionId),
      displayText: header,
    });
    if (!delivered.ok) {
      return toolText(JSON.stringify({ ok: false, botId: targetBot.id, error: delivered.error }), false);
    }
    this.notifyChanged();
    return toolText(JSON.stringify({
      ok: true,
      botId: targetBot.id,
      botName: targetBot.name,
      threadId: targetSessionId,
      delivered: delivered.route === 'steer' ? 'steered' : 'started',
    }));
  }

  notifyChanged(snapshot?: BotListSnapshot): void {
    if (!this.deps.emitChanged) return;
    try {
      this.deps.emitChanged(snapshot ?? this.list());
    } catch (error) {
      this.deps.log?.(`failed emitting bots:changed: ${String(error)}`);
    }
  }
}
