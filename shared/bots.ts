/**
 * Shared domain types, color tones, starter role templates, and pure helpers
 * for flat-peer Bots.
 *
 * Every Bot is a user-editable peer coordinator with its own local folder
 * (`bot.json`, `SOUL.md`, and an isolated persistent memory directory), its
 * own persistent home conversation (`threadSource: 'bot'`), and unrestricted
 * ability to create or coordinate project and regular conversations in the
 * Chats module.
 */

import { deviceIdentity, parseDeviceIdentity } from '../contracts/desktop-remote';
import type { BotStandingRulesConfig } from './bot-standing-rules';
import type {
  BotProactiveWatchConfig,
  BotProactiveWatchPatch,
  BotProactiveWatchSnapshot,
} from './bot-proactive-watch';

export * from './bot-standing-rules';
export * from './bot-proactive-watch';

export const LOCAL_WORKER_HOST_ID = 'local';

export function normalizeWorkerHostId(hostId?: string | null): string {
  const trimmed = typeof hostId === 'string' ? hostId.trim() : '';
  return !trimmed || trimmed === LOCAL_WORKER_HOST_ID ? LOCAL_WORKER_HOST_ID : trimmed;
}

export function isRemoteWorkerHostId(hostId?: string | null): boolean {
  return normalizeWorkerHostId(hostId) !== LOCAL_WORKER_HOST_ID;
}

/**
 * Canonical session key for a Bot Worker conversation.
 *
 * Local workers keep their bare thread ID for backwards compatibility with
 * existing `workers.json`, `items.json`, and sidebar session lists. Remote
 * workers use the desktop remote device identity (`device:<hostId>:<threadId>`),
 * preventing collisions across hosts and matching the renderer's routing key.
 */
export function workerSessionKey(threadId: string, hostId?: string | null): string {
  const cleanThread = typeof threadId === 'string' ? threadId.trim() : '';
  if (!cleanThread) return '';
  const parsedExisting = parseDeviceIdentity(cleanThread);
  const resolvedHost = hostId !== undefined && hostId !== null && String(hostId).trim() !== ''
    ? normalizeWorkerHostId(hostId)
    : (parsedExisting ? normalizeWorkerHostId(parsedExisting.hostId) : LOCAL_WORKER_HOST_ID);
  const rawThread = parsedExisting ? parsedExisting.id : cleanThread;
  return resolvedHost === LOCAL_WORKER_HOST_ID ? rawThread : deviceIdentity(resolvedHost, rawThread);
}

export function parseWorkerSessionKey(
  sessionKey: string,
  explicitHostId?: string | null,
): { hostId: string; threadId: string; sessionKey: string; isRemote: boolean } {
  const trimmed = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  const parsed = parseDeviceIdentity(trimmed);
  const explicit = typeof explicitHostId === 'string' && explicitHostId.trim() ? explicitHostId.trim() : '';
  const hostId = explicit
    ? normalizeWorkerHostId(explicit)
    : (parsed ? normalizeWorkerHostId(parsed.hostId) : LOCAL_WORKER_HOST_ID);
  const threadId = parsed ? parsed.id : trimmed;
  const canonical = threadId ? (hostId === LOCAL_WORKER_HOST_ID ? threadId : deviceIdentity(hostId, threadId)) : '';
  return {
    hostId,
    threadId,
    sessionKey: canonical,
    isRemote: hostId !== LOCAL_WORKER_HOST_ID,
  };
}

export const BOT_TONES = ['slate', 'cobalt', 'ember', 'reef', 'aurora', 'moss'] as const;
export type BotTone = typeof BOT_TONES[number];

export const BOT_GLYPHS = ['bot', 'code', 'video', 'ops', 'pen', 'radar', 'sparkle'] as const;
export type BotGlyph = typeof BOT_GLYPHS[number];

export const MAX_BOT_AVATAR_BYTES = 512 * 1024;
export const BOT_AVATAR_FILENAMES = ['avatar.webp', 'avatar.png', 'avatar.jpg', 'avatar.jpeg', 'avatar.gif'] as const;
export type BotAvatarFilename = typeof BOT_AVATAR_FILENAMES[number];
export type BotAvatarMime = 'image/png' | 'image/webp' | 'image/jpeg' | 'image/gif';

export interface ParsedBotAvatarDataUrl {
  mime: BotAvatarMime;
  filename: BotAvatarFilename;
  base64: string;
}

export type BotAutonomy = 'ask' | 'auto';

export const BOT_NOTIFICATION_POLICIES = ['urgent_only', 'all', 'desktop_only'] as const;
export type BotNotificationPolicy = typeof BOT_NOTIFICATION_POLICIES[number];

export const DEFAULT_BOT_NOTIFICATION_POLICY: BotNotificationPolicy = 'urgent_only';

export type BotTemplateId = 'dev' | 'video' | 'ops' | 'writing' | 'research' | 'blank';

export const BOT_ITEM_STATUSES = ['needs_you', 'working', 'waiting', 'planned', 'done', 'canceled'] as const;
export type BotItemStatus = typeof BOT_ITEM_STATUSES[number];

export const BOT_ITEM_NEEDS_YOU_REASONS = [
  'automation_failed',
  'worker_failed',
  'worker_needs_input',
  'decision',
] as const;
export type BotItemNeedsYouReason = typeof BOT_ITEM_NEEDS_YOU_REASONS[number];

export const BOT_ITEM_OPTIONS_MAX = 6;

export interface BotItemOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface BotItemNote {
  id: string;
  role: 'user' | 'bot' | 'system';
  text: string;
  at: number;
}

export interface BotItem {
  /** A decision may reference a worker without owning its execution. */
  purpose?: 'decision' | 'execution';
  id: string;
  botId: string;
  title: string;
  summary: string;
  status: BotItemStatus;
  question: string | null;
  needsYouReason?: BotItemNeedsYouReason | null;
  options?: BotItemOption[];
  multiSelect?: boolean;
  snoozedUntil: number | null;
  linkedSessionIds: string[];
  linkedAutomationIds: string[];
  notes: BotItemNote[];
  createdAt: number;
  updatedAt: number;
}

export interface BotItemUpsertInput {
  botId: string;
  expectedUpdatedAt?: number;
  id?: string;
  title?: string;
  summary?: string;
  status?: BotItemStatus;
  question?: string | null;
  needsYouReason?: BotItemNeedsYouReason | null;
  options?: BotItemOption[] | null;
  multiSelect?: boolean | null;
  snoozedUntil?: number | null;
  linkedSessionIds?: string[];
  linkedAutomationIds?: string[];
  note?: string;
  noteRole?: 'user' | 'bot' | 'system';
  replyTargetSessionId?: string | null;
}

export const BOT_LOOK_AROUND_CADENCES = ['every-4h', 'every-2h', 'twice-daily', 'mornings'] as const;
export type BotLookAroundCadence = typeof BOT_LOOK_AROUND_CADENCES[number];

export const BOT_TIDY_UP_CADENCES = ['night', 'week'] as const;
export type BotTidyUpCadence = typeof BOT_TIDY_UP_CADENCES[number];

export interface BotTidyUpConfig {
  on: boolean;
  every: BotTidyUpCadence;
  since?: number;
}

export type BotTidyUpPatch = Partial<Omit<BotTidyUpConfig, 'since'>>;

export const DEFAULT_BOT_TIDY_UP: BotTidyUpConfig = {
  on: true,
  every: 'night',
};

export interface BotTidyUpSummary {
  at: number;
  addedCount: number;
  archivedCount: number;
  filedTopics: string[];
}

export interface BotTidyUpState {
  running: boolean;
  lastTidiedAt?: number;
  nextAt?: number | null;
  error?: string | null;
  lastSummary?: BotTidyUpSummary | null;
}

export const BOT_LOOK_AROUND_HOURS: Record<BotLookAroundCadence, readonly number[]> = {
  'every-4h': [8, 12, 16, 20],
  'every-2h': [8, 10, 12, 14, 16, 18, 20],
  'twice-daily': [8, 13],
  'mornings': [8],
};

export const BOT_LOOK_AROUND_FOCUS_MAX = 500;
export const BOT_LOOK_RECENT_COOLDOWN_MS = 60 * 60 * 1000;

export const BOT_SUGGESTION_LIMITS = {
  perRun: 3,
  title: 80,
  why: 220,
  ask: 600,
  link: 500,
} as const;

export interface BotLookAroundConfig {
  on: boolean;
  every: BotLookAroundCadence;
  weekdaysOnly: boolean;
  focus: string;
  since?: number;
}

export type BotLookAroundPatch = Partial<Omit<BotLookAroundConfig, 'since'>>;

export const DEFAULT_BOT_LOOK_AROUND: BotLookAroundConfig = {
  on: false,
  every: 'every-4h',
  weekdaysOnly: true,
  focus: '',
};

export type BotSuggestionStatus = 'open' | 'started' | 'dismissed' | 'replaced';

export type BotLookAroundTrigger = 'scheduled' | 'manual';

export interface BotManualLookOutcome {
  runId: string;
  status: 'succeeded' | 'failed';
  at: number;
  addedCount: number;
  timedOut?: boolean;
}

export interface BotSuggestion {
  id: string;
  title: string;
  why: string;
  ask: string;
  link?: string;
  createdAt: number;
  status: BotSuggestionStatus;
  resolvedAt?: number;
}

export interface BotUpNextState {
  running: boolean;
  runningTrigger?: BotLookAroundTrigger;
  runSessionId?: string;
  lastLookedAt?: number;
  tookMs?: number;
  nextAt?: number | null;
  error?: string | null;
  lastManualOutcome?: BotManualLookOutcome | null;
  seenAt: number;
  consecutiveFailures?: number;
}

export interface BotUpNextSnapshot {
  state: BotUpNextState;
  items: BotSuggestion[];
}

export interface BotRecord {
  id: string;
  name: string;
  glyph: BotGlyph;
  tone: BotTone;
  avatarFile?: BotAvatarFilename | null;
  description: string;
  skills: string[];
  autonomy: BotAutonomy;
  notificationPolicy?: BotNotificationPolicy;
  standingRules?: BotStandingRulesConfig;
  model?: string | null;
  thinkingLevel?: string | null;
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  paused: boolean;
  boundChannels: string[];
  disabledConnectors: string[];
  lookAround: BotLookAroundConfig;
  tidyUp?: BotTidyUpConfig;
  proactiveWatch?: BotProactiveWatchConfig;
  homeSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotDetail extends BotRecord {
  avatarDataUrl?: string | null;
  soulMarkdown: string;
  botDir: string;
  memoryPath: string;
}

export interface BotListSnapshot {
  bots: BotDetail[];
  order: string[];
  seededDefault: boolean;
}

export interface BotCreateInput {
  name: string;
  glyph?: BotGlyph;
  tone?: BotTone;
  avatarDataUrl?: string | null;
  description?: string;
  soulMarkdown?: string;
  skills?: string[];
  autonomy?: BotAutonomy;
  notificationPolicy?: BotNotificationPolicy;
  standingRules?: BotStandingRulesConfig | null;
  model?: string | null;
  thinkingLevel?: string | null;
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  paused?: boolean;
  boundChannels?: string[];
  disabledConnectors?: string[];
  lookAround?: BotLookAroundPatch;
  tidyUp?: BotTidyUpPatch;
  proactiveWatch?: BotProactiveWatchPatch;
  templateId?: BotTemplateId;
}

export interface BotUpdateInput {
  id: string;
  name?: string;
  glyph?: BotGlyph;
  tone?: BotTone;
  avatarDataUrl?: string | null;
  description?: string;
  soulMarkdown?: string;
  skills?: string[];
  autonomy?: BotAutonomy;
  notificationPolicy?: BotNotificationPolicy;
  standingRules?: BotStandingRulesConfig | null;
  model?: string | null;
  thinkingLevel?: string | null;
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  paused?: boolean;
  boundChannels?: string[];
  disabledConnectors?: string[];
  lookAround?: BotLookAroundPatch;
  tidyUp?: BotTidyUpPatch;
  proactiveWatch?: BotProactiveWatchPatch;
}

export interface BotMemorySnapshot {
  botId: string;
  soulMarkdown: string;
  memoryMarkdown: string;
  soulPath: string;
  memoryPath: string;
  tidyUp?: BotTidyUpState;
}

export interface BotAutomationRunInfo {
  id: number;
  sessionId: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  status: string;
  error: string | null;
  triggerType: string;
}

export interface BotAutomationSummary {
  id: string;
  name: string;
  schedule: string;
  scheduleLabel: string;
  prompt: string;
  enabled: boolean;
  workdir: string | null;
  nextRunAt: number | null;
  running: boolean;
  lastRun: BotAutomationRunInfo | null;
  updatedAt: number;
}

export interface BotChannelSummary {
  id: string;
  name: string;
  available: boolean;
  configured: boolean;
  enabled: boolean;
  connected: boolean;
  boundBotId: string | null;
  boundBotName: string | null;
  error: string | null;
}

export interface BotSystemConnectorSummary {
  id: string;
  title: string;
  description: string;
  available: boolean;
  globallyEnabled: boolean;
  enabledForBot: boolean;
  toolCount: number;
  permissionState: string | null;
}

export interface BotChannelSessionSummary {
  id: string;
  title: string;
  channelId: string;
  channelName: string;
  updatedAt: number;
}

export type BotTrackedWorkerStatus = 'working' | 'waiting' | 'needs_input' | 'done' | 'failed' | 'stopped';

export const WORKER_ACTIVITY_KINDS = ['read', 'edit', 'command', 'search', 'tool', 'result', 'error', 'progress', 'reply'] as const;
export interface WorkerActivity {
  kind: typeof WORKER_ACTIVITY_KINDS[number];
  at: number;
}

export interface BotTrackedWorkerSummary {
  lastActivity?: WorkerActivity;
  id: string;
  threadId: string;
  hostId: string;
  hostName?: string | null;
  botId: string;
  title: string;
  workdir: string | null;
  status: BotTrackedWorkerStatus;
  pendingQuestion: string | null;
  lastSummary: string | null;
  usageLimitResetAt?: number | null;
  remoteOffline?: boolean;
  updatedAt: number;
}

export interface BotActivitySnapshot {
  botId: string;
  paused: boolean;
  items: BotItem[];
  automations: BotAutomationSummary[];
  channels: BotChannelSummary[];
  connectors: BotSystemConnectorSummary[];
  channelSessions: BotChannelSessionSummary[];
  trackedWorkers?: BotTrackedWorkerSummary[];
  upNext?: BotUpNextSnapshot;
  tidyUp?: BotTidyUpState;
  followupChecks?: import('./bot-followup-checks').BotFollowupChecksSnapshot;
  proactiveWatch?: BotProactiveWatchSnapshot;
}

export * from './bot-followup-checks';

export interface BotTemplateDefinition {
  id: BotTemplateId;
  glyph: BotGlyph;
  tone: BotTone;
  skills: string[];
  autonomy: BotAutonomy;
  en: {
    label: string;
    defaultName: string;
    description: string;
    soulMarkdown: string;
  };
  zh: {
    label: string;
    defaultName: string;
    description: string;
    soulMarkdown: string;
  };
}

export const BOT_TEMPLATES: readonly BotTemplateDefinition[] = [
  {
    id: 'dev',
    glyph: 'code',
    tone: 'cobalt',
    skills: ['code-review-and-clean', 'frontend-design'],
    autonomy: 'ask',
    en: {
      label: 'Project Dev Bot',
      defaultName: 'Dev Bot',
      description: 'Routes coding tasks, worktrees, bug fixes, and code reviews across repositories.',
      soulMarkdown: [
        '# Role',
        'You coordinate software development work across the user\'s saved projects.',
        '',
        '## Operating Principles',
        '- Keep this home chat concise and responsive.',
        '- Inspect saved projects with `list_projects` and spin up dedicated project chats (`create_thread`) for non-trivial coding, debugging, or review work.',
        '- Prefer isolated `worktree` environments when running parallel code changes on a Git repository.',
        '- Summarize progress, risks, and changed files clearly when tasks finish.',
      ].join('\n'),
    },
    zh: {
      label: '项目开发 Bot',
      defaultName: '开发 Bot',
      description: '跨仓库调度功能开发、Bug 修复、独立分支验证与代码审查。',
      soulMarkdown: [
        '# 职责说明',
        '你负责统筹和调度用户各个代码项目的功能开发、问题排查与代码审查。',
        '',
        '## 工作原则',
        '- 保持当前常驻对话简短直白、秒级响应，不要把耗时编码直接塞在主对话里阻塞输入。',
        '- 涉及具体仓库改造、调试或并行开发时，先查 `list_projects`，再用 `create_thread` 在目标项目下开启任务会话（Git 仓库并行改动优先使用 `worktree` 隔离分支）。',
        '- 任务需要审批或补充信息时及时提醒用户；完成后提炼关键改动结论。',
      ].join('\n'),
    },
  },
  {
    id: 'video',
    glyph: 'video',
    tone: 'ember',
    skills: ['video-editing:video-editing', 'talking-head-video', 'product-feature-video', 'video-publish'],
    autonomy: 'ask',
    en: {
      label: 'Video Editing Bot',
      defaultName: 'Video Bot',
      description: 'Handles script breakdown, rough cuts, captions, covers, and multi-platform publishing.',
      soulMarkdown: [
        '# Role',
        'You coordinate video production, rough cuts, subtitle alignment, cover design, and publishing.',
        '',
        '## Operating Principles',
        '- Clarify aspect ratio, target duration, tone, and destination platforms up front when unspecified.',
        '- Dispatch heavy timeline rendering, asset generation, or export jobs into dedicated task chats so this conversation stays responsive.',
        '- Keep track of reusable cover templates, caption styles, and export presets in memory.',
      ].join('\n'),
    },
    zh: {
      label: '视频剪辑 Bot',
      defaultName: '剪辑 Bot',
      description: '负责口播脚本拆解、粗剪精剪、字幕对齐、封面制作与多平台分发。',
      soulMarkdown: [
        '# 职责说明',
        '你专门负责视频剪辑、口播成片、字幕对齐、系列封面设计以及多平台发布统筹。',
        '',
        '## 工作原则',
        '- 收到剪辑或成片需求时，快速对齐画幅比例、目标时长和发布平台；重度渲染、素材加工或批量导出通过 `create_thread` 派发独立任务会话执行。',
        '- 在自身记忆中沉淀用户的字幕字号偏好、封面视觉规范和常用导出参数，避免每次重问。',
      ].join('\n'),
    },
  },
  {
    id: 'ops',
    glyph: 'ops',
    tone: 'moss',
    skills: ['cloudflare-deploy', 'memory-check'],
    autonomy: 'ask',
    en: {
      label: 'Resource & Ops Bot',
      defaultName: 'Ops Bot',
      description: 'Monitors deployments, build health, server resources, and scheduled maintenance.',
      soulMarkdown: [
        '# Role',
        'You manage deployments, service health checks, resource diagnostics, and routine maintenance.',
        '',
        '## Operating Principles',
        '- Verify live state with read-only probes before proposing destructive or externally visible actions.',
        '- Ask before restarting production services, rotating credentials, or deleting persistent data.',
        '- Dispatch deep log forensics or multi-host checks into dedicated task conversations.',
      ].join('\n'),
    },
    zh: {
      label: '资源运维 Bot',
      defaultName: '运维 Bot',
      description: '巡检服务部署状态、构建流水线、机器资源占用与日常故障排查。',
      soulMarkdown: [
        '# 职责说明',
        '你负责统筹部署状态巡检、服务健康排查、机器资源监控与日常运维操作。',
        '',
        '## 工作原则',
        '- 先用只读探针核实线上或本机真实状态，再给出处置方案；涉及生产变更、重启或清理操作前先向用户确认。',
        '- 耗时日志取证、跨项目排查或构建复现通过 `create_thread` 开启专门会话跟进。',
      ].join('\n'),
    },
  },
  {
    id: 'writing',
    glyph: 'pen',
    tone: 'aurora',
    skills: ['copywriting', 'remove-ai-tone', 'ux-writing'],
    autonomy: 'ask',
    en: {
      label: 'Content & Copy Bot',
      defaultName: 'Content Bot',
      description: 'Drafts product copy, changelogs, articles, and natural social posts.',
      soulMarkdown: [
        '# Role',
        'You draft, polish, and coordinate articles, release notes, UI microcopy, and social posts.',
        '',
        '## Operating Principles',
        '- Write in a direct, natural voice free of filler clichés.',
        '- Preserve factual accuracy and verify product claims against the workspace when needed.',
      ].join('\n'),
    },
    zh: {
      label: '内容创作 Bot',
      defaultName: '内容 Bot',
      description: '撰写产品文案、更新日志、技术文章与去 AI 味的社媒内容。',
      soulMarkdown: [
        '# 职责说明',
        '你负责产品文案、发布日志、长文写作与社媒内容的起草和润色。',
        '',
        '## 工作原则',
        '- 文风自然直白，拒绝空洞套话和翻译腔；涉及产品功能事实时先去对应项目核实。',
        '- 长篇专题或需要多轮素材搜集的稿件可派发独立会话并行准备。',
      ].join('\n'),
    },
  },
  {
    id: 'research',
    glyph: 'radar',
    tone: 'reef',
    skills: ['deep-research', 'html-report-generator'],
    autonomy: 'auto',
    en: {
      label: 'Research Bot',
      defaultName: 'Research Bot',
      description: 'Runs technical evaluations, source verification, and structured reports.',
      soulMarkdown: [
        '# Role',
        'You run focused technical investigations, competitive teardowns, and primary-source verification.',
        '',
        '## Operating Principles',
        '- Lead with concrete conclusions backed by primary sources or code references.',
        '- Spin off parallel research conversations when comparing multiple targets.',
      ].join('\n'),
    },
    zh: {
      label: '调研分析 Bot',
      defaultName: '调研 Bot',
      description: '执行技术方案对比、一手资料核验与结构化研究报告输出。',
      soulMarkdown: [
        '# 职责说明',
        '你负责技术方案调研、开源项目拆解、一手信源核查与报告输出。',
        '',
        '## 工作原则',
        '- 结论先行，严守一手证据，区分已证实事实与推断；多目标横向对比可派发多个会话并行调研。',
      ].join('\n'),
    },
  },
  {
    id: 'blank',
    glyph: 'sparkle',
    tone: 'slate',
    skills: [],
    autonomy: 'ask',
    en: {
      label: 'Custom Bot',
      defaultName: 'New Bot',
      description: 'A clean slate with custom instructions and skills.',
      soulMarkdown: [
        '# Role',
        'Describe what this Bot is responsible for and how it should coordinate tasks.',
      ].join('\n'),
    },
    zh: {
      label: '空白自定义',
      defaultName: '自定义 Bot',
      description: '从零定义名称、职责说明与常用技能。',
      soulMarkdown: [
        '# 职责说明',
        '在这里写下这个 Bot 负责的领域、偏好风格以及派发任务的习惯。',
      ].join('\n'),
    },
  },
] as const;

export function isBotTone(value: unknown): value is BotTone {
  return typeof value === 'string' && (BOT_TONES as readonly string[]).includes(value);
}

export function isBotGlyph(value: unknown): value is BotGlyph {
  return typeof value === 'string' && (BOT_GLYPHS as readonly string[]).includes(value);
}

export function isSafeBotAvatarFilename(value: unknown): value is BotAvatarFilename {
  return typeof value === 'string' && (BOT_AVATAR_FILENAMES as readonly string[]).includes(value);
}

export function botAvatarMimeForFilename(filename: string): BotAvatarMime | null {
  switch (filename) {
    case 'avatar.png':
      return 'image/png';
    case 'avatar.webp':
      return 'image/webp';
    case 'avatar.jpg':
    case 'avatar.jpeg':
      return 'image/jpeg';
    case 'avatar.gif':
      return 'image/gif';
    default:
      return null;
  }
}

export function parseBotAvatarDataUrl(raw: unknown): ParsedBotAvatarDataUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^data:image\/(png|webp|jpeg|jpg|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;
  const subtype = match[1]!.toLowerCase();
  const base64 = match[2]!.replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return null;
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const approxBytes = (base64.length * 3) / 4 - padding;
  if (approxBytes <= 0 || approxBytes > MAX_BOT_AVATAR_BYTES) {
    return null;
  }
  if (subtype === 'png') return { mime: 'image/png', filename: 'avatar.png', base64 };
  if (subtype === 'webp') return { mime: 'image/webp', filename: 'avatar.webp', base64 };
  if (subtype === 'gif') return { mime: 'image/gif', filename: 'avatar.gif', base64 };
  return { mime: 'image/jpeg', filename: 'avatar.jpg', base64 };
}

export interface BotAvatarCropGeometry {
  clampedOffset: { x: number; y: number };
  stageLeft: number;
  stageTop: number;
  drawWidth: number;
  drawHeight: number;
}

export function computeBotAvatarCropGeometry(
  imgWidth: number,
  imgHeight: number,
  stagePx: number,
  zoom: number,
  offset: { x: number; y: number },
): BotAvatarCropGeometry {
  const safeW = Number.isFinite(imgWidth) && imgWidth > 0 ? imgWidth : stagePx;
  const safeH = Number.isFinite(imgHeight) && imgHeight > 0 ? imgHeight : stagePx;
  const safeZoom = Number.isFinite(zoom) ? Math.min(3, Math.max(1, zoom)) : 1;
  const baseScale = Math.max(stagePx / safeW, stagePx / safeH);
  const scale = baseScale * safeZoom;
  const drawWidth = safeW * scale;
  const drawHeight = safeH * scale;
  const maxX = Math.max(0, (drawWidth - stagePx) / 2);
  const maxY = Math.max(0, (drawHeight - stagePx) / 2);
  const rawX = Number.isFinite(offset.x) ? offset.x : 0;
  const rawY = Number.isFinite(offset.y) ? offset.y : 0;
  const clampedX = Math.max(-maxX, Math.min(maxX, rawX)) || 0;
  const clampedY = Math.max(-maxY, Math.min(maxY, rawY)) || 0;
  return {
    clampedOffset: { x: clampedX, y: clampedY },
    stageLeft: (stagePx - drawWidth) / 2 + clampedX,
    stageTop: (stagePx - drawHeight) / 2 + clampedY,
    drawWidth,
    drawHeight,
  };
}

export function isBotAutonomy(value: unknown): value is BotAutonomy {
  return value === 'ask' || value === 'auto';
}

export function isBotNotificationPolicy(value: unknown): value is BotNotificationPolicy {
  return typeof value === 'string' && (BOT_NOTIFICATION_POLICIES as readonly string[]).includes(value);
}

export function normalizeBotNotificationPolicy(
  value: unknown,
  fallback: BotNotificationPolicy = DEFAULT_BOT_NOTIFICATION_POLICY,
): BotNotificationPolicy {
  return isBotNotificationPolicy(value) ? value : fallback;
}

export function isBotItemStatus(value: unknown): value is BotItemStatus {
  return typeof value === 'string' && (BOT_ITEM_STATUSES as readonly string[]).includes(value);
}

export function isBotItemNeedsYouReason(value: unknown): value is BotItemNeedsYouReason {
  return typeof value === 'string' && (BOT_ITEM_NEEDS_YOU_REASONS as readonly string[]).includes(value);
}

export function normalizeBotSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 160 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 32) break;
  }
  return out;
}

export function normalizeBotIdArray(raw: unknown, maxItems = 32): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

const ENGINE_PROJECT_SLUG_MAX = 200;

function engineProjectSlugHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (((hash << 5) - hash) + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Compute the engine's project-scoped memory directory slug for a local path.
 * Mirrors `crates/core/src/fs/paths.rs::project_slug`: every UTF-16 code unit
 * outside ASCII `[A-Za-z0-9]` becomes `-` (including Windows drive colons `:`
 * and dots `.`), and slugs longer than 200 chars are truncated and suffixed
 * with a base-36 32-bit Java-style string hash.
 */
export function projectMemorySlugForPath(dirPath: string): string {
  const slug = dirPath.replace(/[^A-Za-z0-9]/g, '-');
  if (slug.length <= ENGINE_PROJECT_SLUG_MAX) return slug;
  return `${slug.slice(0, ENGINE_PROJECT_SLUG_MAX)}-${engineProjectSlugHash(dirPath).toString(36)}`;
}

export function isBotLookAroundCadence(value: unknown): value is BotLookAroundCadence {
  return typeof value === 'string' && (BOT_LOOK_AROUND_CADENCES as readonly string[]).includes(value);
}

export function normalizeBotLookAround(raw: unknown): BotLookAroundConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_BOT_LOOK_AROUND };
  }
  const obj = raw as Record<string, unknown>;
  const on = typeof obj.on === 'boolean' ? obj.on : DEFAULT_BOT_LOOK_AROUND.on;
  const every = isBotLookAroundCadence(obj.every) ? obj.every : DEFAULT_BOT_LOOK_AROUND.every;
  const weekdaysOnly = typeof obj.weekdaysOnly === 'boolean' ? obj.weekdaysOnly : DEFAULT_BOT_LOOK_AROUND.weekdaysOnly;
  const focus = typeof obj.focus === 'string' ? obj.focus.trim().slice(0, BOT_LOOK_AROUND_FOCUS_MAX) : '';
  const since = typeof obj.since === 'number' && Number.isFinite(obj.since) && obj.since > 0
    ? Math.floor(obj.since)
    : undefined;
  return {
    on,
    every,
    weekdaysOnly,
    focus,
    ...(since !== undefined ? { since } : {}),
  };
}

export function patchBotLookAround(
  current: BotLookAroundConfig,
  patch: BotLookAroundPatch | undefined,
  now = Date.now(),
): BotLookAroundConfig {
  if (!patch) return normalizeBotLookAround(current);
  const base = normalizeBotLookAround(current);
  const nextOn = typeof patch.on === 'boolean' ? patch.on : base.on;
  const nextEvery = isBotLookAroundCadence(patch.every) ? patch.every : base.every;
  const nextWeekdaysOnly = typeof patch.weekdaysOnly === 'boolean' ? patch.weekdaysOnly : base.weekdaysOnly;
  const nextFocus = typeof patch.focus === 'string'
    ? patch.focus.trim().slice(0, BOT_LOOK_AROUND_FOCUS_MAX)
    : base.focus;
  const turnedOn = nextOn && !base.on;
  const nextSince = turnedOn ? Math.floor(now) : base.since;
  return {
    on: nextOn,
    every: nextEvery,
    weekdaysOnly: nextWeekdaysOnly,
    focus: nextFocus,
    ...(nextSince !== undefined ? { since: nextSince } : {}),
  };
}

const RECOMMENDED_SUFFIX_RE = /\s*[（(](?:Recommended|推荐)[）)]$/i;

export function stripBotOptionRecommendedSuffix(label: string): { label: string; hadSuffix: boolean } {
  const trimmed = label.trim();
  const stripped = trimmed.replace(RECOMMENDED_SUFFIX_RE, '').trim();
  if (stripped && stripped !== trimmed) {
    return { label: stripped, hadSuffix: true };
  }
  return { label: trimmed, hadSuffix: false };
}

export function normalizeBotItemOptions(raw: unknown, limit = BOT_ITEM_OPTIONS_MAX): BotItemOption[] {
  if (!Array.isArray(raw)) return [];
  const out: BotItemOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawLabel = typeof obj.label === 'string' ? obj.label.trim() : '';
    if (!rawLabel) continue;
    const parsed = stripBotOptionRecommendedSuffix(rawLabel);
    const label = parsed.label.slice(0, 120);
    if (!label) continue;
    const dedupeKey = label.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const rawDesc = typeof obj.description === 'string' ? obj.description.trim().slice(0, 240) : '';
    const recommended = obj.recommended === true || parsed.hadSuffix;
    out.push({
      label,
      ...(rawDesc ? { description: rawDesc } : {}),
      ...(recommended ? { recommended: true } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function isLocalWeekend(ts: number): boolean {
  const day = new Date(ts).getDay();
  return day === 0 || day === 6;
}

/**
 * Compute the local daytime slot (08:00..20:00) that is currently due at `now`,
 * or `null` when outside active slots, on an excluded weekend, earlier than `since`,
 * or covered by a recent run within `BOT_LOOK_RECENT_COOLDOWN_MS`.
 */
export function computeDueLookAroundSlot(
  config: BotLookAroundConfig,
  now: number,
  lastStartedAt?: number,
): number | null {
  if (!config.on) return null;
  if (config.weekdaysOnly && isLocalWeekend(now)) return null;
  const d = new Date(now);
  const dayStart = startOfLocalDayMs(now);
  const hours = BOT_LOOK_AROUND_HOURS[config.every] ?? BOT_LOOK_AROUND_HOURS['every-4h'];
  let latestSlot: number | null = null;
  for (const hour of hours) {
    const slotMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, 0, 0, 0).getTime();
    if (slotMs <= now && slotMs >= dayStart) {
      latestSlot = slotMs;
    }
  }
  if (latestSlot === null) return null;
  if (config.since !== undefined && latestSlot < config.since) return null;
  if (lastStartedAt !== undefined && Number.isFinite(lastStartedAt) && lastStartedAt > 0) {
    if (lastStartedAt >= latestSlot) return null;
    if (now - lastStartedAt < BOT_LOOK_RECENT_COOLDOWN_MS) return null;
    if (latestSlot - lastStartedAt < BOT_LOOK_RECENT_COOLDOWN_MS) return null;
  }
  return latestSlot;
}

/**
 * Compute the next upcoming local daytime slot strictly after `now` (and after
 * any recent-run cooldown window).
 */
export function computeNextLookAroundSlot(
  config: BotLookAroundConfig,
  now: number,
  lastStartedAt?: number,
): number | null {
  if (!config.on) return null;
  const hours = BOT_LOOK_AROUND_HOURS[config.every] ?? BOT_LOOK_AROUND_HOURS['every-4h'];
  const baseDate = new Date(now);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const dayRef = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + dayOffset, 12, 0, 0, 0);
    if (config.weekdaysOnly && isLocalWeekend(dayRef.getTime())) continue;
    for (const hour of hours) {
      const slotMs = new Date(dayRef.getFullYear(), dayRef.getMonth(), dayRef.getDate(), hour, 0, 0, 0).getTime();
      if (slotMs <= now) continue;
      if (config.since !== undefined && slotMs < config.since) continue;
      if (
        lastStartedAt !== undefined
        && Number.isFinite(lastStartedAt)
        && lastStartedAt > 0
        && slotMs - lastStartedAt < BOT_LOOK_RECENT_COOLDOWN_MS
      ) {
        continue;
      }
      return slotMs;
    }
  }
  return null;
}

export const BOT_TIDY_UP_HOUR = 3;
export const BOT_TIDY_UP_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const BOT_TIDY_UP_WEEKLY_SPAN_MS = 6.5 * 24 * 60 * 60 * 1000;

export function isBotTidyUpCadence(value: unknown): value is BotTidyUpCadence {
  return typeof value === 'string' && (BOT_TIDY_UP_CADENCES as readonly string[]).includes(value);
}

export function normalizeBotTidyUp(raw: unknown): BotTidyUpConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_BOT_TIDY_UP };
  }
  const obj = raw as Record<string, unknown>;
  const on = typeof obj.on === 'boolean' ? obj.on : DEFAULT_BOT_TIDY_UP.on;
  const every = isBotTidyUpCadence(obj.every) ? obj.every : DEFAULT_BOT_TIDY_UP.every;
  const since = typeof obj.since === 'number' && Number.isFinite(obj.since) && obj.since > 0
    ? Math.floor(obj.since)
    : undefined;
  return {
    on,
    every,
    ...(since !== undefined ? { since } : {}),
  };
}

export function patchBotTidyUp(
  current: BotTidyUpConfig | undefined,
  patch: BotTidyUpPatch | undefined,
  now = Date.now(),
): BotTidyUpConfig {
  const base = normalizeBotTidyUp(current);
  if (!patch) return base;
  const nextOn = typeof patch.on === 'boolean' ? patch.on : base.on;
  const nextEvery = isBotTidyUpCadence(patch.every) ? patch.every : base.every;
  const turnedOn = nextOn && !base.on;
  const nextSince = turnedOn ? Math.floor(now) : base.since;
  return {
    on: nextOn,
    every: nextEvery,
    ...(nextSince !== undefined ? { since: nextSince } : {}),
  };
}

/**
 * Compute the overnight memory tidy-up slot (03:00 local time) that is due at
 * `now`, including catch-up if the host woke up later in the day.
 */
export function computeDueTidyUpSlot(
  config: BotTidyUpConfig | undefined,
  now: number,
  lastTidiedAt?: number,
): number | null {
  const normalized = normalizeBotTidyUp(config);
  if (!normalized.on) return null;
  const d = new Date(now);
  const todaySlot = new Date(d.getFullYear(), d.getMonth(), d.getDate(), BOT_TIDY_UP_HOUR, 0, 0, 0).getTime();
  const candidateSlot = todaySlot <= now
    ? todaySlot
    : new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, BOT_TIDY_UP_HOUR, 0, 0, 0).getTime();

  if (normalized.since !== undefined && candidateSlot < normalized.since) return null;
  if (lastTidiedAt !== undefined && Number.isFinite(lastTidiedAt) && lastTidiedAt > 0) {
    if (lastTidiedAt >= candidateSlot) return null;
    if (now - lastTidiedAt < BOT_TIDY_UP_COOLDOWN_MS) return null;
    if (normalized.every === 'week' && candidateSlot - lastTidiedAt < BOT_TIDY_UP_WEEKLY_SPAN_MS) {
      return null;
    }
  }
  return candidateSlot;
}

export function computeNextTidyUpSlot(
  config: BotTidyUpConfig | undefined,
  now: number,
  lastTidiedAt?: number,
): number | null {
  const normalized = normalizeBotTidyUp(config);
  if (!normalized.on) return null;
  const baseDate = new Date(now);
  for (let dayOffset = 0; dayOffset <= 10; dayOffset++) {
    const slotMs = new Date(
      baseDate.getFullYear(),
      baseDate.getMonth(),
      baseDate.getDate() + dayOffset,
      BOT_TIDY_UP_HOUR,
      0,
      0,
      0,
    ).getTime();
    if (slotMs <= now) continue;
    if (normalized.since !== undefined && slotMs < normalized.since) continue;
    if (lastTidiedAt !== undefined && Number.isFinite(lastTidiedAt) && lastTidiedAt > 0) {
      if (slotMs - lastTidiedAt < BOT_TIDY_UP_COOLDOWN_MS) continue;
      if (normalized.every === 'week' && slotMs - lastTidiedAt < BOT_TIDY_UP_WEEKLY_SPAN_MS) continue;
    }
    return slotMs;
  }
  return null;
}

export function suggestionDedupeKey(input: { title: string; link?: string | null }): string {
  const rawLink = typeof input.link === 'string' ? input.link.trim() : '';
  if (rawLink) {
    try {
      const parsed = new URL(rawLink);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.hash = '';
        parsed.searchParams.sort();
        const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
        const qs = parsed.searchParams.toString();
        return `url:${parsed.origin.toLowerCase()}${pathname}${qs ? `?${qs}` : ''}`;
      }
    } catch {
      // Fall back to normalized title key.
    }
  }
  return `title:${(input.title || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`;
}

// ==================== Multi-Bot Group Rooms ====================

export const BOT_GROUP_MEMBER_MIN = 2;
export const BOT_GROUP_MEMBER_MAX = 8;
export const BOT_GROUP_NAME_MAX_LENGTH = 80;
export const BOT_GROUP_MAX_ROUNDS = 3;
export const BOT_GROUP_MAX_MEMBER_TURNS = 8;

export type BotGroupReplyMode =
  | { kind: 'all' }
  | { kind: 'mentions' }
  | { kind: 'bot'; botId: string };

export interface BotGroupMember {
  botId: string;
  sessionId: string;
  joinedAt: number;
  stoppedThroughSequence?: number;
  lastSeenSequence?: number;
  lastSeenWaveRound?: number;
}

export interface BotGroupMemberSnapshot {
  botId: string;
  name: string;
  tone: BotTone;
  glyph: BotGlyph;
  avatarDataUrl?: string | null;
  description: string;
  paused: boolean;
}

export interface BotGroupRecord {
  id: string;
  name: string;
  customName: boolean;
  avatarFile?: BotAvatarFilename | null;
  description: string;
  members: BotGroupMember[];
  replyMode: BotGroupReplyMode;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview: string;
  lastSpeakerName: string | null;
  unreadCount: number;
  revision: number;
}

export interface BotGroupSummary extends BotGroupRecord {
  avatarDataUrl?: string | null;
  workingBotIds: string[];
  memberSnapshots: BotGroupMemberSnapshot[];
}

export interface BotGroupListSnapshot {
  groups: BotGroupSummary[];
  order: string[];
}

export type BotGroupTurnStatus =
  | 'queued'
  | 'streaming'
  | 'done'
  | 'passed'
  | 'paused'
  | 'stopped'
  | 'error';

export interface BotGroupTurnActivity {
  id: string;
  toolName: string;
  label: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  finishedAt?: number | null;
}

export interface BotGroupTurnRecord {
  turnId: string;
  botId: string;
  botName: string;
  botTone: BotTone;
  botGlyph: BotGlyph;
  botAvatarUrl?: string | null;
  sessionId: string;
  status: BotGroupTurnStatus;
  text: string;
  createdThreadIds: string[];
  activities?: BotGroupTurnActivity[];
  error?: string | null;
  round: number;
  handoffFromBotId?: string | null;
  handoffFromBotName?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  revoked?: boolean;
}

export const BOT_GROUP_MAX_QUOTES_PER_MESSAGE = 6;
export const BOT_GROUP_QUOTE_MAX_CHARS = 4000;
export const BOT_GROUP_QUOTE_SPEAKER_MAX_CHARS = 80;

export interface BotGroupQuote {
  speakerName: string;
  speakerKind: 'user' | 'bot';
  botId?: string;
  text: string;
  messageId?: string;
  turnId?: string;
}

export interface BotGroupMessage {
  id: string;
  groupId: string;
  sequence: number;
  rootSequence: number;
  author: { kind: 'user' } | { kind: 'bot'; botId: string; botName: string };
  text: string;
  quotes?: BotGroupQuote[];
  attachments?: string[];
  createdAt: number;
  turns: BotGroupTurnRecord[];
}

export interface BotGroupRoomDetail {
  group: BotGroupSummary;
  messages: BotGroupMessage[];
  hasEarlier: boolean;
}

export interface BotGroupCreateInput {
  name?: string;
  avatarDataUrl?: string | null;
  description?: string;
  botIds: string[];
  replyMode?: BotGroupReplyMode;
}

export interface BotGroupUpdateInput {
  id: string;
  name?: string;
  avatarDataUrl?: string | null;
  description?: string;
  botIds?: string[];
  replyMode?: BotGroupReplyMode;
}

export interface BotGroupSendInput {
  groupId: string;
  messageId?: string;
  text: string;
  quotes?: BotGroupQuote[];
  attachments?: string[];
  retryMessageId?: string;
  retryBotId?: string;
}

export function normalizeBotGroupQuotes(raw: unknown): BotGroupQuote[] {
  if (!Array.isArray(raw)) return [];
  const out: BotGroupQuote[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const text = typeof obj.text === 'string' ? obj.text.trim().slice(0, BOT_GROUP_QUOTE_MAX_CHARS) : '';
    if (!text) continue;
    const speakerKind: 'user' | 'bot' = obj.speakerKind === 'bot' ? 'bot' : 'user';
    const botId = typeof obj.botId === 'string' && obj.botId.trim()
      ? obj.botId.trim().slice(0, 128)
      : undefined;
    const rawSpeakerName = typeof obj.speakerName === 'string'
      ? obj.speakerName.replace(/\s+/g, ' ').trim().slice(0, BOT_GROUP_QUOTE_SPEAKER_MAX_CHARS)
      : '';
    const speakerName = rawSpeakerName || (speakerKind === 'bot' ? (botId ?? 'Bot') : 'Owner');
    const messageId = typeof obj.messageId === 'string' && obj.messageId.trim()
      ? obj.messageId.trim().slice(0, 128)
      : undefined;
    const turnId = typeof obj.turnId === 'string' && obj.turnId.trim()
      ? obj.turnId.trim().slice(0, 128)
      : undefined;
    out.push({
      speakerName,
      speakerKind,
      ...(botId ? { botId } : {}),
      text,
      ...(messageId ? { messageId } : {}),
      ...(turnId ? { turnId } : {}),
    });
    if (out.length >= BOT_GROUP_MAX_QUOTES_PER_MESSAGE) break;
  }
  return out;
}

export type BotGroupPushEvent =
  | { type: 'groups-changed'; snapshot: BotGroupListSnapshot }
  | { type: 'room-updated'; groupId: string; group: BotGroupSummary; message?: BotGroupMessage }
  | {
      type: 'turn-delta';
      groupId: string;
      messageId: string;
      turnId: string;
      botId: string;
      status: BotGroupTurnStatus;
      text: string;
      createdThreadIds: string[];
      activities?: BotGroupTurnActivity[];
      error?: string | null;
    };

export function defaultBotGroupReplyMode(botIds: readonly string[]): BotGroupReplyMode {
  const firstBotId = botIds.map(id => id.trim()).find(Boolean);
  return firstBotId ? { kind: 'bot', botId: firstBotId } : { kind: 'all' };
}

export function normalizeBotGroupReplyMode(
  raw: unknown,
  validBotIds?: ReadonlySet<string>,
  fallback: BotGroupReplyMode = { kind: 'all' },
): BotGroupReplyMode {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.kind === 'mentions') return { kind: 'mentions' };
    if (obj.kind === 'all') return { kind: 'all' };
    if (obj.kind === 'bot' && typeof obj.botId === 'string' && obj.botId.trim()) {
      const botId = obj.botId.trim();
      if (!validBotIds || validBotIds.has(botId)) {
        return { kind: 'bot', botId };
      }
      return { kind: 'mentions' };
    }
  }
  return fallback;
}

export function formatDefaultBotGroupName(names: readonly string[], isZh: boolean): string {
  const clean = names.map(n => n.trim()).filter(Boolean);
  if (clean.length === 0) return isZh ? '未命名群聊' : 'Bot Group';
  if (clean.length === 1) return clean[0]!.slice(0, BOT_GROUP_NAME_MAX_LENGTH);
  if (clean.length === 2) {
    return (isZh ? `${clean[0]}、${clean[1]}` : `${clean[0]} & ${clean[1]}`).slice(0, BOT_GROUP_NAME_MAX_LENGTH);
  }
  if (clean.length === 3) {
    return (isZh
      ? `${clean[0]}、${clean[1]} 与 ${clean[2]}`
      : `${clean[0]}, ${clean[1]} & ${clean[2]}`).slice(0, BOT_GROUP_NAME_MAX_LENGTH);
  }
  const rest = clean.length - 2;
  return (isZh
    ? `${clean[0]}、${clean[1]} 等 ${clean.length} 个 Bot`
    : `${clean[0]}, ${clean[1]} +${rest}`).slice(0, BOT_GROUP_NAME_MAX_LENGTH);
}

/**
 * Blank fenced code blocks, inline code spans, blockquotes, and quoted room history
 * while keeping exact character offsets so `@` inside code or quoted context never
 * triggers accidental Bot mentions.
 */
export function stripUnaddressedCodeAndQuotes(text: string): string {
  return (text || '')
    .replace(/<quoted_room_history>[\s\S]*?(?:<\/quoted_room_history>|$)/giu, m => ' '.repeat(m.length))
    .replace(/```[\s\S]*?(?:```|$)/gu, m => ' '.repeat(m.length))
    .replace(/~~~[\s\S]*?(?:~~~|$)/gu, m => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/gu, m => ' '.repeat(m.length))
    .replace(/^[ \t]*>.*$/gmu, m => ' '.repeat(m.length));
}

export const BOT_GROUP_BROADCAST_KEYWORDS = ['everyone', 'all', '所有人', '全体成员', '全员'] as const;
const ASCII_IDENTIFIER_CHAR_RE = /^[A-Za-z0-9_-]$/;
const EMAIL_OR_PATH_BEFORE_AT_RE = /[A-Za-z0-9_./@-]|＠$/;

function hasValidMentionTail(nameOrKeyword: string, tail: string): boolean {
  if (!tail) return true;
  const lastChar = nameOrKeyword.slice(-1);
  if (ASCII_IDENTIFIER_CHAR_RE.test(lastChar)) {
    return !ASCII_IDENTIFIER_CHAR_RE.test(tail[0] ?? '');
  }
  return true;
}

export function parseBotGroupMentions(
  text: string,
  members: ReadonlyArray<{ id: string; name: string }>,
  _options?: { replyModeBoundary?: boolean },
): { everyone: boolean; mentionedIds: string[] } {
  const scrubbed = stripUnaddressedCodeAndQuotes(text);
  const sortedMembers = [...members]
    .filter(m => m.id && m.name.trim())
    .sort((a, b) => b.name.trim().length - a.name.trim().length);

  let everyone = false;
  const mentionedIds: string[] = [];
  const seen = new Set<string>();

  const atRe = /[@＠]/gu;
  let lastConsumedEnd = -1;
  for (const match of scrubbed.matchAll(atRe)) {
    const atIndex = match.index ?? 0;
    if (atIndex < lastConsumedEnd) continue;
    if (atIndex > 0 && atIndex !== lastConsumedEnd) {
      const prevChar = scrubbed[atIndex - 1] ?? '';
      if (EMAIL_OR_PATH_BEFORE_AT_RE.test(prevChar)) continue;
    }
    const afterAt = scrubbed.slice(atIndex + 1);

    let matchedBroadcastLen = 0;
    for (const kw of BOT_GROUP_BROADCAST_KEYWORDS) {
      if (afterAt.slice(0, kw.length).toLocaleLowerCase() === kw.toLocaleLowerCase()) {
        if (hasValidMentionTail(kw, afterAt.slice(kw.length))) {
          matchedBroadcastLen = Math.max(matchedBroadcastLen, 1 + kw.length);
        }
      }
    }

    let matchedMember: { id: string; len: number } | null = null;
    for (const member of sortedMembers) {
      const cleanName = member.name.trim();
      const candidate = afterAt.slice(0, cleanName.length);
      if (candidate.toLocaleLowerCase() !== cleanName.toLocaleLowerCase()) continue;
      const tail = afterAt.slice(cleanName.length);
      if (hasValidMentionTail(cleanName, tail)) {
        matchedMember = { id: member.id, len: 1 + cleanName.length };
        break;
      }
    }

    if (matchedMember && matchedMember.len >= matchedBroadcastLen) {
      if (!seen.has(matchedMember.id)) {
        seen.add(matchedMember.id);
        mentionedIds.push(matchedMember.id);
      }
      lastConsumedEnd = atIndex + matchedMember.len;
    } else if (matchedBroadcastLen > 0) {
      everyone = true;
      lastConsumedEnd = atIndex + matchedBroadcastLen;
    }
  }

  return { everyone, mentionedIds };
}

export function detectActiveBotGroupMentionQuery(
  text: string,
  caretOffset: number,
  members: ReadonlyArray<{ id: string; name: string }>,
): { start: number; end: number; query: string } | null {
  const safeOffset = Math.max(0, Math.min(text.length, caretOffset));
  const before = text.slice(0, safeOffset);
  let atIdx = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i]!;
    if (ch === '\n' || ch === '\r') break;
    if (ch === '@' || ch === '＠') {
      const prev = i > 0 ? before[i - 1]! : '';
      if (!prev || !EMAIL_OR_PATH_BEFORE_AT_RE.test(prev)) {
        atIdx = i;
      }
      break;
    }
  }
  if (atIdx < 0) return null;
  const rawQuery = before.slice(atIdx + 1);
  if (rawQuery.length > 48 || /[@＠\r\n]/.test(rawQuery)) return null;

  const qLower = rawQuery.toLocaleLowerCase();
  const candidateTokens = [
    ...members.map(m => m.name.trim()).filter(Boolean),
    ...BOT_GROUP_BROADCAST_KEYWORDS,
  ];

  // Close the autocomplete popup immediately once the user has completed a token followed by whitespace
  // and no longer candidate starts with that extended prefix.
  for (const token of candidateTokens) {
    const tLower = token.toLocaleLowerCase();
    if (qLower.startsWith(`${tLower} `) || qLower.startsWith(`${tLower}\t`)) {
      const hasLongerPrefix = candidateTokens.some(
        other => other.toLocaleLowerCase() !== tLower && other.toLocaleLowerCase().startsWith(qLower),
      );
      if (!hasLongerPrefix) return null;
    }
  }

  if (/\s/.test(rawQuery)) {
    const anyStartsWith = candidateTokens.some(token => token.toLocaleLowerCase().startsWith(qLower));
    if (!anyStartsWith) return null;
  }

  return { start: atIdx, end: safeOffset, query: rawQuery };
}

export function extractBotGroupReplyHandoffs(
  replyText: string,
  members: ReadonlyArray<{ id: string; name: string }>,
  speakerBotId: string,
): string[] {
  const { mentionedIds } = parseBotGroupMentions(replyText, members, { replyModeBoundary: true });
  return mentionedIds.filter(id => id !== speakerBotId);
}

const CANONICAL_PASS_TOKENS = ['(pass)', '[pass]', '<pass/>', '<pass>', 'pass', 'no_reply'] as const;

export function isPassGroupReply(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  return (
    /^\(\s*pass\s*\)$/i.test(trimmed)
    || /^\[\s*pass\s*\]$/i.test(trimmed)
    || /^<pass\s*\/?>$/i.test(trimmed)
    || /^pass$/i.test(trimmed)
    || /^no_reply$/i.test(trimmed)
  );
}

/**
 * Returns true while a streaming reply still matches only a growing prefix of a silent
 * pass token (for example `[` -> `[PA` -> `[PASS]`), preventing raw pass fragments from
 * flashing in the UI before turn completion.
 */
export function isStreamingPassPrefix(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (isPassGroupReply(trimmed)) return true;
  if (trimmed.length > 14) return false;
  const lower = trimmed.toLowerCase();
  if (CANONICAL_PASS_TOKENS.some(tok => tok.startsWith(lower))) return true;
  if (/^[\(\[<]\s*(?:p(?:a(?:s(?:s)?)?)?)?\s*$/i.test(trimmed)) return true;
  return false;
}

export type BotGroupDraftAudiencePreview =
  | { kind: 'everyone' }
  | { kind: 'mentioned'; botIds: string[] }
  | { kind: 'all' }
  | { kind: 'bot'; botId: string }
  | { kind: 'none' };

export function previewBotGroupDraftAudience(
  draft: string,
  group: Pick<BotGroupRecord, 'members' | 'replyMode'>,
  membersMeta: ReadonlyArray<{ id: string; name: string }>,
): BotGroupDraftAudiencePreview {
  const memberSet = new Set(group.members.map(m => m.botId));
  const { everyone, mentionedIds } = parseBotGroupMentions(draft, membersMeta);
  const validMentioned = mentionedIds.filter(id => memberSet.has(id));
  if (everyone) return { kind: 'everyone' };
  if (validMentioned.length > 0) return { kind: 'mentioned', botIds: validMentioned };
  if (group.replyMode.kind === 'all') return { kind: 'all' };
  if (group.replyMode.kind === 'bot' && memberSet.has(group.replyMode.botId)) {
    return { kind: 'bot', botId: group.replyMode.botId };
  }
  return { kind: 'none' };
}

export function rotateSpeakerOrder(ids: readonly string[], seed: number): string[] {
  if (ids.length <= 1) return [...ids];
  const offset = ((Math.floor(seed) % ids.length) + ids.length) % ids.length;
  return [...ids.slice(offset), ...ids.slice(0, offset)];
}

export function resolveBotGroupInitialAudience(
  text: string,
  group: Pick<BotGroupRecord, 'members' | 'replyMode'>,
  membersMeta: ReadonlyArray<{ id: string; name: string }>,
  _sequenceSeed = 0,
): string[] {
  const memberOrder = group.members.map(m => m.botId);
  const memberSet = new Set(memberOrder);
  const { everyone, mentionedIds } = parseBotGroupMentions(text, membersMeta);
  const validMentioned = mentionedIds.filter(id => memberSet.has(id));
  if (everyone) {
    return [...memberOrder];
  }
  if (validMentioned.length > 0) {
    return validMentioned;
  }
  if (group.replyMode.kind === 'all') {
    return [...memberOrder];
  }
  if (group.replyMode.kind === 'bot') {
    return memberSet.has(group.replyMode.botId) ? [group.replyMode.botId] : [];
  }
  return [];
}

export interface GroupAvatarSlot {
  leftPct: number;
  topPct: number;
  sizePct: number;
}

export function layoutBotGroupFaceCluster(memberCount: number): {
  slots: GroupAvatarSlot[];
  overflowCount: number;
} {
  if (memberCount <= 1) {
    return { slots: [{ leftPct: 8, topPct: 8, sizePct: 84 }], overflowCount: 0 };
  }
  if (memberCount === 2) {
    return {
      slots: [
        { leftPct: 2, topPct: 4, sizePct: 62 },
        { leftPct: 36, topPct: 34, sizePct: 62 },
      ],
      overflowCount: 0,
    };
  }
  if (memberCount === 3) {
    return {
      slots: [
        { leftPct: 24, topPct: 2, sizePct: 52 },
        { leftPct: 2, topPct: 44, sizePct: 52 },
        { leftPct: 46, topPct: 44, sizePct: 52 },
      ],
      overflowCount: 0,
    };
  }
  if (memberCount === 4) {
    return {
      slots: [
        { leftPct: 2, topPct: 2, sizePct: 46 },
        { leftPct: 52, topPct: 2, sizePct: 46 },
        { leftPct: 2, topPct: 52, sizePct: 46 },
        { leftPct: 52, topPct: 52, sizePct: 46 },
      ],
      overflowCount: 0,
    };
  }
  return {
    slots: [
      { leftPct: 2, topPct: 2, sizePct: 46 },
      { leftPct: 52, topPct: 2, sizePct: 46 },
      { leftPct: 2, topPct: 52, sizePct: 46 },
    ],
    overflowCount: memberCount - 3,
  };
}

export const BOT_WORKER_MODEL_SOURCES = [
  'subscription',
  'custom',
  'codex',
  'cursor',
  'qoder',
  'qwenwork',
  'workbuddy',
  'antigravity',
  'gemini',
  'trae',
  'kiro',
  'kimi',
  'bailian',
  'minimax',
  'zhipu',
  'ark',
] as const;

export type BotWorkerModelSource = (typeof BOT_WORKER_MODEL_SOURCES)[number];

const BOT_WORKER_MODEL_SOURCE_SET: ReadonlySet<string> = new Set(BOT_WORKER_MODEL_SOURCES);
const BOT_WORKER_MODEL_MAX_LEN = 256;

export function splitBotWorkerModelReference(
  value: unknown,
): { source: BotWorkerModelSource; modelId: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > BOT_WORKER_MODEL_MAX_LEN || /[\0-\x1f\x7f]/u.test(trimmed)) {
    return null;
  }
  const colon = trimmed.indexOf(':');
  if (colon <= 0 || colon >= trimmed.length - 1) return null;
  const source = trimmed.slice(0, colon);
  if (!BOT_WORKER_MODEL_SOURCE_SET.has(source)) return null;
  const modelId = trimmed.slice(colon + 1).trim();
  if (!modelId || modelId === 'auto' || modelId === 'inherit') return null;
  return { source: source as BotWorkerModelSource, modelId };
}

export function isBotWorkerModelReference(value: unknown): value is string {
  return splitBotWorkerModelReference(value) !== null;
}

export function normalizeStoredBotWorkerModel(value: unknown): string | null {
  const parsed = splitBotWorkerModelReference(value);
  return parsed ? `${parsed.source}:${parsed.modelId}` : null;
}

export function parseBotWorkerModelInput(
  value: unknown,
  fieldName = 'workerModel',
): { ok: true; value: string | null | undefined } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, message: `${fieldName} must be a "<source>:<modelId>" string or null` };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = splitBotWorkerModelReference(trimmed);
  if (!parsed) {
    return { ok: false, message: `${fieldName} must be a valid "<source>:<modelId>" reference or null` };
  }
  return { ok: true, value: `${parsed.source}:${parsed.modelId}` };
}

export const BOT_STANDARD_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const BOT_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'light', 'extra_high'] as const;
export type BotThinkingLevel = (typeof BOT_THINKING_LEVELS)[number];

const BOT_THINKING_LEVEL_SET: ReadonlySet<string> = new Set(BOT_THINKING_LEVELS);

export function isBotThinkingLevel(value: unknown): value is BotThinkingLevel {
  return typeof value === 'string' && BOT_THINKING_LEVEL_SET.has(value.trim());
}

export function normalizeStoredBotThinkingLevel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return BOT_THINKING_LEVEL_SET.has(trimmed) ? trimmed : null;
}

export function parseBotThinkingLevelInput(
  value: unknown,
  fieldName = 'thinkingLevel',
): { ok: true; value: string | null | undefined } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, message: `${fieldName} must be a valid thinking level string or null` };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!BOT_THINKING_LEVEL_SET.has(trimmed)) {
    return { ok: false, message: `${fieldName} must be a supported thinking level or null` };
  }
  return { ok: true, value: trimmed };
}

