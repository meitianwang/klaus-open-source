/**
 * Shared contract types, hard guardrail limits, scheduling helpers, fingerprint
 * matching, deduplication key normalization, and topic extraction for the
 * independent Bot Proactive Watch service.
 */

export const BOT_PROACTIVE_WATCH_CADENCES = ['daily', 'twice-daily'] as const;
export type BotProactiveWatchCadence = (typeof BOT_PROACTIVE_WATCH_CADENCES)[number];

export interface BotProactiveWatchSlotTime {
  hour: number;
  minute: number;
}

export const BOT_PROACTIVE_WATCH_SLOTS: Record<
  BotProactiveWatchCadence,
  readonly BotProactiveWatchSlotTime[]
> = {
  daily: [{ hour: 9, minute: 30 }],
  'twice-daily': [
    { hour: 9, minute: 30 },
    { hour: 18, minute: 30 },
  ],
};

const DAY_MS = 24 * 60 * 60 * 1000;

export const BOT_PROACTIVE_WATCH_LIMITS = {
  maxRunsPerDay: 2,
  runTimeoutMs: 5 * 60 * 1000,
  maxConsecutiveFailures: 3,
  maxConcurrentGlobal: 1,
  wakeSettleMs: 20_000,
  dedupeRetentionDays: 90,
  dedupeRetentionMs: 90 * DAY_MS,
  muteCooldownDays: 30,
  muteCooldownMs: 30 * DAY_MS,
  maxGoodNewsPerDay: 1,
  maxNeedsActionPerDay: 2,
  minScoreThreshold: 6,
  minSuggestedTopics: 3,
  maxSuggestedTopics: 5,
  maxTopics: 8,
  maxWebSearchesPerRun: 6,
  maxFetchesPerRun: 6,
  minScheduledCooldownMs: 4 * 60 * 60 * 1000,
  maxTitleChars: 120,
  maxQueryChars: 240,
  maxSummaryChars: 600,
  maxDraftChars: 1_600,
  maxStoredLedgerEntries: 2_000,
  maxStoredRuns: 40,
} as const;

export const BOT_PROACTIVE_WATCH_TOPIC_KINDS = [
  'github_repo',
  'product_mention',
  'release_watch',
  'ecosystem',
  'custom',
] as const;
export type BotProactiveWatchTopicKind = (typeof BOT_PROACTIVE_WATCH_TOPIC_KINDS)[number];

export interface BotProactiveWatchTopicFingerprints {
  /** Bound `owner/repo` slugs (lowercase) to avoid namesake collisions. */
  repos: string[];
  /** Bound official domains (e.g. `example.com`) for disambiguation. */
  domains: string[];
  /** Distinguishing context keywords required alongside generic names. */
  keywords: string[];
  /** Optional negative keywords that disqualify unrelated matches. */
  excludeKeywords?: string[];
}

export interface BotProactiveWatchTopic {
  id: string;
  title: string;
  kind: BotProactiveWatchTopicKind;
  query: string;
  fingerprints: BotProactiveWatchTopicFingerprints;
  enabled: boolean;
}

export interface BotProactiveWatchSources {
  /** Public web articles, media coverage, and ecosystem discussions (read-only). */
  publicWeb: boolean;
  /** Configured GitHub repositories read-only inspection (`gh` / public API). */
  githubReadOnly: boolean;
  /** Separate explicit opt-in required for email connectors (default false). */
  emailReadOnly: boolean;
  /** Separate explicit opt-in allowlist for private connectors (calendar/docs/notes). */
  privateConnectors: string[];
}

export interface BotProactiveWatchConfig {
  on: boolean;
  cadence: BotProactiveWatchCadence;
  /** Timestamp when the owner explicitly confirmed the watch topics and enabled the radar. */
  confirmedAt: number | null;
  topics: BotProactiveWatchTopic[];
  sources: BotProactiveWatchSources;
  since?: number;
}

export interface BotProactiveWatchPatch {
  on?: boolean;
  cadence?: BotProactiveWatchCadence;
  confirmedAt?: number | null;
  topics?: BotProactiveWatchTopic[];
  sources?: Partial<BotProactiveWatchSources>;
}

export const DEFAULT_BOT_PROACTIVE_WATCH_SOURCES: BotProactiveWatchSources = {
  publicWeb: true,
  githubReadOnly: true,
  emailReadOnly: false,
  privateConnectors: [],
};

export const DEFAULT_BOT_PROACTIVE_WATCH: BotProactiveWatchConfig = {
  on: false,
  cadence: 'daily',
  confirmedAt: null,
  topics: [],
  sources: {
    publicWeb: true,
    githubReadOnly: true,
    emailReadOnly: false,
    privateConnectors: [],
  },
};

export type BotProactiveWatchFindingCategory = 'needs_action' | 'fyi_good_news';

export interface BotProactiveWatchFinding {
  id: string;
  topicId: string;
  category: BotProactiveWatchFindingCategory;
  title: string;
  summary: string;
  url?: string;
  repoRef?: string;
  domain?: string;
  score: number;
  /** Ready-to-copy reply draft for `needs_action` items; never sent automatically. */
  draftReply?: string;
  /** Source hint (e.g. `github`, `public_web`, `email`, `private_connector`). */
  sourceKind: 'github' | 'public_web' | 'email' | 'private_connector';
  discoveredAt: number;
}

export interface BotProactiveWatchMuteEntry {
  kind: 'topic' | 'domain';
  value: string;
  label?: string;
  mutedAt: number;
  expiresAt: number;
}

export interface BotProactiveWatchDailyUsage {
  dateKey: string;
  runsToday: number;
  needsActionSent: number;
  goodNewsSent: number;
}

export type BotProactiveWatchRunOutcome =
  | 'quiet_no_new_signals'
  | 'quiet_below_threshold'
  | 'delivered'
  | 'failed'
  | 'stopped'
  | 'skipped_budget';

export interface BotProactiveWatchSnapshot {
  running: boolean;
  runningTrigger?: 'scheduled' | 'manual';
  lastRunAt: number | null;
  lastOutcome: BotProactiveWatchRunOutcome | null;
  lastError: string | null;
  nextAt: number | null;
  consecutiveFailures: number;
  autoDisabledReason: string | null;
  dailyUsage: BotProactiveWatchDailyUsage;
  activeMutes: BotProactiveWatchMuteEntry[];
  ledgerCount: number;
  limits: {
    maxRunsPerDay: number;
    runTimeoutMs: number;
    maxConsecutiveFailures: number;
    dedupeRetentionDays: number;
    muteCooldownDays: number;
    maxGoodNewsPerDay: number;
    maxNeedsActionPerDay: number;
  };
}

export interface BotProactiveWatchSuggestTopicsResult {
  botId: string;
  topics: BotProactiveWatchTopic[];
}

export interface BotProactiveWatchRunResult {
  ok: boolean;
  botId: string;
  started?: boolean;
  reason?: string;
  proactiveWatch: BotProactiveWatchSnapshot;
}

export interface BotProactiveWatchMuteResult {
  ok: boolean;
  botId: string;
  proactiveWatch: BotProactiveWatchSnapshot;
}

const EMAIL_CONNECTOR_IDS = new Set([
  'email',
  'google-gmail',
  'gmail',
  'mail',
  'macos-mail',
  'imap',
]);

const PRIVATE_CONNECTOR_IDS = new Set([
  'google-calendar',
  'calendar',
  'macos-calendar',
  'dingtalk-docs',
  'wecom-docs',
  'notes',
  'macos-notes',
  'reminders',
  'macos-reminders',
  'contacts',
  'macos-contacts',
  'messages',
  'macos-messages',
  'photos',
  'macos-photos',
  'safari',
  'macos-safari',
]);

const GITHUB_CONNECTOR_IDS = new Set(['github']);

function normalizeConnectorKey(connectorId: string): string {
  return connectorId
    .trim()
    .toLowerCase()
    .replace(/^mcp__/, '')
    .replace(/^host-/, '')
    .replace(/^klaus-/, '');
}

export function isProactiveWatchEmailConnector(connectorId: string): boolean {
  const clean = normalizeConnectorKey(connectorId);
  if (!clean) return false;
  if (EMAIL_CONNECTOR_IDS.has(clean)) return true;
  return /(?:^|[-_])(?:mail|gmail|imap|smtp)(?:$|[-_])/.test(clean);
}

export function isProactiveWatchPrivateConnector(connectorId: string): boolean {
  const clean = normalizeConnectorKey(connectorId);
  if (!clean || isProactiveWatchEmailConnector(clean)) return false;
  if (PRIVATE_CONNECTOR_IDS.has(clean)) return true;
  return /(?:^|[-_])(?:calendar|docs|notes|reminders|contacts|messages|photos|drive|feishu|lark|dingtalk|wecom|slack|notion)(?:$|[-_])/.test(clean);
}

/**
 * Enforces explicit source authorization for connectors inside a Proactive Watch
 * session. Email and private connectors are blocked by default unless separately
 * opted in by the owner.
 */
export function isConnectorAuthorizedForProactiveWatch(
  connectorId: string,
  sources: BotProactiveWatchSources | undefined,
): boolean {
  const normalized = normalizeBotProactiveWatchSources(sources);
  const clean = normalizeConnectorKey(connectorId);
  if (!clean) return false;
  if (GITHUB_CONNECTOR_IDS.has(clean)) {
    return normalized.githubReadOnly;
  }
  if (isProactiveWatchEmailConnector(clean)) {
    return normalized.emailReadOnly;
  }
  if (isProactiveWatchPrivateConnector(clean)) {
    const allowed = new Set(normalized.privateConnectors.map(normalizeConnectorKey));
    return allowed.has(clean) || allowed.has(connectorId.trim().toLowerCase());
  }
  // Unknown non-public connectors are denied unless explicitly listed in privateConnectors.
  const allowed = new Set(normalized.privateConnectors.map(normalizeConnectorKey));
  return allowed.has(clean) || allowed.has(connectorId.trim().toLowerCase());
}

export function isBotProactiveWatchCadence(value: unknown): value is BotProactiveWatchCadence {
  return (
    typeof value === 'string' &&
    (BOT_PROACTIVE_WATCH_CADENCES as readonly string[]).includes(value)
  );
}

export function isBotProactiveWatchTopicKind(value: unknown): value is BotProactiveWatchTopicKind {
  return (
    typeof value === 'string' &&
    (BOT_PROACTIVE_WATCH_TOPIC_KINDS as readonly string[]).includes(value)
  );
}

function cleanStringList(raw: unknown, maxItems: number, maxLen: number, lowercase = false): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed) continue;
    const finalVal = lowercase ? trimmed.toLowerCase() : trimmed;
    const dedupeKey = finalVal.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(finalVal);
    if (out.length >= maxItems) break;
  }
  return out;
}

const CANONICAL_UUID_GLOBAL = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const CANONICAL_UUID_EXACT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_HEX_EXACT = /^[0-9a-f]{24,}$/i;
const OPAQUE_WORKTREE_SLUG = /^[a-z0-9._-]+-\d{8}-\d{6}-[0-9a-f]{6,}$/i;
const OPAQUE_PREFIXED_ID = /^(?:bot|ws|session|thread|item|run|worktree|wt)[-_][0-9a-f]{6,}(?:-[0-9a-f]{4,})*$/i;

/**
 * Returns true when a folder name, project ID, or token looks like an internal
 * opaque identifier (UUID, long hex hash, worktree slug, or internal ID) that
 * must never be exposed to users as a readable topic title or project name.
 */
export function isOpaqueWatchIdentifier(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return (
    CANONICAL_UUID_EXACT.test(trimmed) ||
    OPAQUE_HEX_EXACT.test(trimmed) ||
    OPAQUE_WORKTREE_SLUG.test(trimmed) ||
    OPAQUE_PREFIXED_ID.test(trimmed)
  );
}

/**
 * Strips or replaces bare UUIDs inside a topic title or search query with a
 * readable fallback label so internal IDs never leak into watch UI or probes.
 */
export function sanitizeProactiveWatchText(raw: string, fallbackLabel?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!CANONICAL_UUID_GLOBAL.test(trimmed)) {
    CANONICAL_UUID_GLOBAL.lastIndex = 0;
    return trimmed;
  }
  CANONICAL_UUID_GLOBAL.lastIndex = 0;
  const cleanFallback = fallbackLabel && !isOpaqueWatchIdentifier(fallbackLabel)
    ? fallbackLabel.trim()
    : '';
  let replaced = trimmed.replace(CANONICAL_UUID_GLOBAL, cleanFallback);
  if (cleanFallback) {
    const escaped = cleanFallback.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    replaced = replaced.replace(new RegExp(`(${escaped})(?:\\s+\\1)+`, 'gi'), '$1');
  }
  replaced = replaced
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s:：·—-]+/, '')
    .replace(/[\s:：·—-]+$/, '')
    .trim();
  return replaced || cleanFallback;
}

export function normalizeRepoSlug(raw: string): string | null {
  const trimmed = raw.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '');
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:$|[/?#])/.exec(trimmed);
  if (!match) return null;
  const owner = match[1]!.toLowerCase();
  const repo = match[2]!.toLowerCase();
  if (isOpaqueWatchIdentifier(owner) || isOpaqueWatchIdentifier(repo)) return null;
  return `${owner}/${repo}`;
}

export function normalizeDomainHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    host = parsed.hostname.toLowerCase();
  } catch {
    host = trimmed.replace(/^https?:\/\//i, '').split(/[/?#:]/)[0] ?? '';
  }
  host = host.replace(/^www\./, '').replace(/\.+$/, '');
  if (!host || !host.includes('.') || /\s/.test(host)) return null;
  return host;
}

export function normalizeBotProactiveWatchTopic(raw: unknown, index = 0): BotProactiveWatchTopic | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawTitle = typeof obj.title === 'string' ? obj.title.trim() : '';
  const rawQuery = typeof obj.query === 'string' ? obj.query.trim() : '';
  if (!rawTitle || !rawQuery) return null;
  const rawId = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
  const id = rawId || `topic-${index + 1}`;
  const kind = isBotProactiveWatchTopicKind(obj.kind) ? obj.kind : 'custom';
  const rawFp = (obj.fingerprints && typeof obj.fingerprints === 'object' && !Array.isArray(obj.fingerprints))
    ? (obj.fingerprints as Record<string, unknown>)
    : {};
  const repos = [...new Set(
    cleanStringList(rawFp.repos, 8, 120, true)
      .map(normalizeRepoSlug)
      .filter((v): v is string => v !== null),
  )];
  const domains = [...new Set(
    cleanStringList(rawFp.domains, 8, 120, true)
      .map(normalizeDomainHost)
      .filter((v): v is string => v !== null),
  )];
  const fallbackLabel = (repos[0]?.split('/')[1] ?? domains[0] ?? '').trim();
  const title = sanitizeProactiveWatchText(rawTitle, fallbackLabel).slice(0, BOT_PROACTIVE_WATCH_LIMITS.maxTitleChars);
  const query = sanitizeProactiveWatchText(rawQuery, fallbackLabel).slice(0, BOT_PROACTIVE_WATCH_LIMITS.maxQueryChars);
  if (!title || !query) return null;
  const keywords = cleanStringList(rawFp.keywords, 12, 64, false)
    .map(kw => sanitizeProactiveWatchText(kw, fallbackLabel))
    .filter(kw => kw.length > 0 && !isOpaqueWatchIdentifier(kw));
  const dedupedKeywords = cleanStringList(keywords, 12, 64, false);
  const excludeKeywords = cleanStringList(rawFp.excludeKeywords, 12, 64, false);
  return {
    id,
    title,
    kind,
    query,
    fingerprints: {
      repos,
      domains,
      keywords: dedupedKeywords,
      ...(excludeKeywords.length > 0 ? { excludeKeywords } : {}),
    },
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
  };
}

export function normalizeBotProactiveWatchSources(raw: unknown): BotProactiveWatchSources {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      publicWeb: DEFAULT_BOT_PROACTIVE_WATCH_SOURCES.publicWeb,
      githubReadOnly: DEFAULT_BOT_PROACTIVE_WATCH_SOURCES.githubReadOnly,
      emailReadOnly: DEFAULT_BOT_PROACTIVE_WATCH_SOURCES.emailReadOnly,
      privateConnectors: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    publicWeb: typeof obj.publicWeb === 'boolean' ? obj.publicWeb : DEFAULT_BOT_PROACTIVE_WATCH_SOURCES.publicWeb,
    githubReadOnly: typeof obj.githubReadOnly === 'boolean' ? obj.githubReadOnly : DEFAULT_BOT_PROACTIVE_WATCH_SOURCES.githubReadOnly,
    // Guardrail: email & private connectors always default false / empty unless explicitly opted in.
    emailReadOnly: obj.emailReadOnly === true,
    privateConnectors: cleanStringList(obj.privateConnectors, 20, 64, true),
  };
}

export function normalizeBotProactiveWatch(raw: unknown): BotProactiveWatchConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...DEFAULT_BOT_PROACTIVE_WATCH,
      topics: [],
      sources: normalizeBotProactiveWatchSources(undefined),
    };
  }
  const obj = raw as Record<string, unknown>;
  const on = obj.on === true;
  const cadence = isBotProactiveWatchCadence(obj.cadence)
    ? obj.cadence
    : DEFAULT_BOT_PROACTIVE_WATCH.cadence;
  const confirmedAt =
    typeof obj.confirmedAt === 'number' && Number.isFinite(obj.confirmedAt) && obj.confirmedAt > 0
      ? Math.floor(obj.confirmedAt)
      : null;
  const since =
    typeof obj.since === 'number' && Number.isFinite(obj.since) && obj.since > 0
      ? Math.floor(obj.since)
      : undefined;
  const rawTopics = Array.isArray(obj.topics) ? obj.topics : [];
  const topics: BotProactiveWatchTopic[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawTopics.length && topics.length < BOT_PROACTIVE_WATCH_LIMITS.maxTopics; i++) {
    const normalized = normalizeBotProactiveWatchTopic(rawTopics[i], i);
    if (!normalized) continue;
    let uniqueId = normalized.id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${normalized.id}-${suffix++}`;
    }
    seenIds.add(uniqueId);
    topics.push({ ...normalized, id: uniqueId });
  }
  return {
    on,
    cadence,
    confirmedAt,
    topics,
    sources: normalizeBotProactiveWatchSources(obj.sources),
    ...(since !== undefined ? { since } : {}),
  };
}

export function patchBotProactiveWatch(
  current: BotProactiveWatchConfig | undefined,
  patch: BotProactiveWatchPatch | undefined,
  now = Date.now(),
): BotProactiveWatchConfig {
  const base = normalizeBotProactiveWatch(current);
  if (!patch) return base;
  const nextOn = typeof patch.on === 'boolean' ? patch.on : base.on;
  const nextCadence = isBotProactiveWatchCadence(patch.cadence) ? patch.cadence : base.cadence;
  const becameActive = nextOn && !base.on;
  const nextConfirmedAt =
    patch.confirmedAt === undefined
      ? (becameActive ? (base.confirmedAt ?? Math.floor(now)) : base.confirmedAt)
      : (typeof patch.confirmedAt === 'number' && Number.isFinite(patch.confirmedAt) && patch.confirmedAt > 0
        ? Math.floor(patch.confirmedAt)
        : null);
  const nextTopics =
    patch.topics !== undefined
      ? normalizeBotProactiveWatch({ ...base, topics: patch.topics }).topics
      : base.topics;
  const nextSources = patch.sources
    ? normalizeBotProactiveWatchSources({ ...base.sources, ...patch.sources })
    : base.sources;
  const nextSince = becameActive ? Math.floor(now) : base.since;
  return {
    on: nextOn,
    cadence: nextCadence,
    confirmedAt: nextConfirmedAt,
    topics: nextTopics,
    sources: nextSources,
    ...(nextSince !== undefined ? { since: nextSince } : {}),
  };
}

/**
 * Proactive Watch activates immediately when enabled — topics are inferred
 * automatically from projects, memory, recent sessions, and active items.
 * Legacy configs persisted with `{ on: true, confirmedAt: null }` migrate
 * seamlessly and become active without manual confirmation.
 */
export function isBotProactiveWatchActive(config: BotProactiveWatchConfig | undefined): boolean {
  return normalizeBotProactiveWatch(config).on;
}

export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Compute the single most recent due slot at or before `now`.
 * After sleep or offline downtime, only the latest missed slot within the past
 * 24 hours is returned — never a backlog of multiple slots.
 */
export function computeDueProactiveWatchSlot(
  config: BotProactiveWatchConfig | undefined,
  now: number,
  state?: {
    lastRunAt?: number | null;
    runsToday?: number;
    todayKey?: string | null;
  },
): number | null {
  const normalized = normalizeBotProactiveWatch(config);
  if (!isBotProactiveWatchActive(normalized)) return null;

  const currentDay = localDateKey(now);
  if (
    state?.todayKey === currentDay &&
    typeof state.runsToday === 'number' &&
    state.runsToday >= BOT_PROACTIVE_WATCH_LIMITS.maxRunsPerDay
  ) {
    return null;
  }

  const slots = BOT_PROACTIVE_WATCH_SLOTS[normalized.cadence];
  const d = new Date(now);
  let latestDue: number | null = null;

  for (let dayOffset = 0; dayOffset >= -1; dayOffset--) {
    const dayRef = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, 12, 0, 0, 0);
    for (const slot of slots) {
      const slotMs = new Date(
        dayRef.getFullYear(),
        dayRef.getMonth(),
        dayRef.getDate(),
        slot.hour,
        slot.minute,
        0,
        0,
      ).getTime();
      if (slotMs > now) continue;
      if (now - slotMs > DAY_MS) continue;
      if (latestDue === null || slotMs > latestDue) {
        latestDue = slotMs;
      }
    }
  }

  if (latestDue === null) return null;

  const floorMs = Math.max(normalized.since ?? 0, normalized.confirmedAt ?? 0);
  if (floorMs > 0 && latestDue < floorMs) return null;

  const lastRunAt = state?.lastRunAt;
  if (typeof lastRunAt === 'number' && Number.isFinite(lastRunAt) && lastRunAt > 0) {
    if (lastRunAt >= latestDue) return null;
    if (now - lastRunAt < BOT_PROACTIVE_WATCH_LIMITS.minScheduledCooldownMs) return null;
  }

  return latestDue;
}

export function computeNextProactiveWatchSlot(
  config: BotProactiveWatchConfig | undefined,
  now: number,
  lastRunAt?: number | null,
): number | null {
  const normalized = normalizeBotProactiveWatch(config);
  if (!isBotProactiveWatchActive(normalized)) return null;

  const slots = BOT_PROACTIVE_WATCH_SLOTS[normalized.cadence];
  const floorMs = Math.max(normalized.since ?? 0, normalized.confirmedAt ?? 0);
  const d = new Date(now);

  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const dayRef = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, 12, 0, 0, 0);
    for (const slot of slots) {
      const slotMs = new Date(
        dayRef.getFullYear(),
        dayRef.getMonth(),
        dayRef.getDate(),
        slot.hour,
        slot.minute,
        0,
        0,
      ).getTime();
      if (slotMs <= now) continue;
      if (floorMs > 0 && slotMs < floorMs) continue;
      if (
        typeof lastRunAt === 'number' &&
        Number.isFinite(lastRunAt) &&
        lastRunAt > 0 &&
        slotMs - lastRunAt < BOT_PROACTIVE_WATCH_LIMITS.minScheduledCooldownMs
      ) {
        continue;
      }
      return slotMs;
    }
  }
  return null;
}

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'ref',
  'ref_src',
  'source',
  'si',
  'mc_cid',
  'mc_eid',
  'spm',
  'from',
]);

export function normalizeWatchUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const keptParams: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lowerKey = k.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) continue;
    keptParams.push([lowerKey, v]);
  }
  keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const query = keptParams.length > 0
    ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
    : '';
  return `${host}${pathname.toLowerCase()}${query}`;
}

export function extractDomainFromUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return normalizeDomainHost(rawUrl);
  }
}

export function extractGitHubRepoRef(rawUrlOrRef: string | null | undefined): string | null {
  if (typeof rawUrlOrRef !== 'string') return null;
  const trimmed = rawUrlOrRef.trim();
  if (!trimmed) return null;
  const direct = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed);
  if (direct) {
    return `${direct[1]!.toLowerCase()}#${direct[2]!}`;
  }
  const urlMatch = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull|discussions)\/(\d+)/i.exec(trimmed);
  if (urlMatch) {
    return `${urlMatch[1]!.toLowerCase()}#${urlMatch[2]!}`;
  }
  return null;
}

export function normalizeWatchTitleFingerprint(title: string | null | undefined): string {
  if (typeof title !== 'string') return '';
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 120);
}

export function buildProactiveWatchDedupeKeys(input: {
  url?: string | null;
  repoRef?: string | null;
  title?: string | null;
}): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (key: string | null) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };

  const repoRef = extractGitHubRepoRef(input.repoRef) ?? extractGitHubRepoRef(input.url);
  if (repoRef) add(`repo:${repoRef}`);

  const normUrl = normalizeWatchUrl(input.url);
  if (normUrl) add(`url:${normUrl}`);

  const normTitle = normalizeWatchTitleFingerprint(input.title);
  if (normTitle.length >= 6) add(`title:${normTitle}`);

  return keys;
}

export function isProactiveWatchMuted(
  mutes: readonly BotProactiveWatchMuteEntry[],
  input: { topicId?: string | null; domain?: string | null; url?: string | null },
  now: number,
): boolean {
  const domain = normalizeDomainHost(input.domain ?? '') ?? extractDomainFromUrl(input.url);
  const topicId = input.topicId?.trim() ?? '';
  for (const entry of mutes) {
    if (entry.expiresAt <= now) continue;
    if (entry.kind === 'topic' && topicId && entry.value === topicId) return true;
    if (entry.kind === 'domain' && domain) {
      const mutedDomain = normalizeDomainHost(entry.value);
      if (mutedDomain && (domain === mutedDomain || domain.endsWith(`.${mutedDomain}`))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Verifies that a candidate signal matches at least one bound fingerprint on its
 * topic (repository slug, official domain, or distinguishing context keyword)
 * and does not match any excluded keyword, preventing namesake false positives.
 */
export function matchesTopicFingerprints(
  candidate: {
    title?: string | null;
    snippet?: string | null;
    url?: string | null;
    repoRef?: string | null;
    domain?: string | null;
  },
  topic: BotProactiveWatchTopic,
): boolean {
  const combined = `${candidate.title ?? ''} ${candidate.snippet ?? ''} ${candidate.url ?? ''} ${candidate.repoRef ?? ''}`.toLowerCase();
  const fp = topic.fingerprints;

  if (fp.excludeKeywords && fp.excludeKeywords.length > 0) {
    for (const neg of fp.excludeKeywords) {
      const cleanNeg = neg.trim().toLowerCase();
      if (cleanNeg && combined.includes(cleanNeg)) return false;
    }
  }

  const candidateDomain = normalizeDomainHost(candidate.domain ?? '') ?? extractDomainFromUrl(candidate.url);
  const candidateRepoRef = extractGitHubRepoRef(candidate.repoRef) ?? extractGitHubRepoRef(candidate.url);
  const candidateRepoSlug = candidateRepoRef ? candidateRepoRef.split('#')[0] : null;

  const hasRepoFp = fp.repos.length > 0;
  const hasDomainFp = fp.domains.length > 0;
  const hasKeywordFp = fp.keywords.length > 0;

  if (!hasRepoFp && !hasDomainFp && !hasKeywordFp) {
    return combined.trim().length > 0;
  }

  // For `github_repo` topics with bound repositories, require an exact bound repo match.
  if (topic.kind === 'github_repo' && hasRepoFp) {
    if (candidateRepoSlug && fp.repos.includes(candidateRepoSlug)) return true;
    for (const repo of fp.repos) {
      if (combined.includes(repo.toLowerCase())) return true;
    }
    return false;
  }

  if (hasRepoFp) {
    if (candidateRepoSlug && fp.repos.includes(candidateRepoSlug)) return true;
    for (const repo of fp.repos) {
      if (combined.includes(repo.toLowerCase())) return true;
    }
  }

  if (hasDomainFp && candidateDomain) {
    for (const domain of fp.domains) {
      if (candidateDomain === domain || candidateDomain.endsWith(`.${domain}`)) {
        return true;
      }
    }
  }
  if (hasDomainFp) {
    for (const domain of fp.domains) {
      if (combined.includes(domain.toLowerCase())) return true;
    }
  }

  if (hasKeywordFp) {
    for (const kw of fp.keywords) {
      const cleanKw = kw.trim().toLowerCase();
      if (cleanKw && combined.includes(cleanKw)) return true;
    }
  }

  return false;
}

export function remainingDailyPushBudget(
  usage: BotProactiveWatchDailyUsage | undefined,
  now: number,
): { needsAction: number; goodNews: number } {
  const today = localDateKey(now);
  if (!usage || usage.dateKey !== today) {
    return {
      needsAction: BOT_PROACTIVE_WATCH_LIMITS.maxNeedsActionPerDay,
      goodNews: BOT_PROACTIVE_WATCH_LIMITS.maxGoodNewsPerDay,
    };
  }
  return {
    needsAction: Math.max(0, BOT_PROACTIVE_WATCH_LIMITS.maxNeedsActionPerDay - usage.needsActionSent),
    goodNews: Math.max(0, BOT_PROACTIVE_WATCH_LIMITS.maxGoodNewsPerDay - usage.goodNewsSent),
  };
}

export interface WatchTopicExtractionInput {
  botName: string;
  botDescription?: string;
  soulMarkdown?: string;
  memoryMarkdown?: string;
  projects?: Array<{
    name: string;
    path: string;
    remoteUrl?: string | null;
  }>;
  activeItemTitles?: string[];
  recentSessionTitles?: string[];
  isChinese?: boolean;
}

const IGNORED_DOMAINS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'gist.github.com',
  'localhost',
  '127.0.0.1',
  'example.com',
  'example.org',
  'npmjs.org',
  'registry.npmjs.org',
]);

function extractReposFromText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const slug = normalizeRepoSlug(raw);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    found.push(slug);
  };

  for (const m of text.matchAll(/(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi)) {
    add(m[1]!);
  }
  for (const m of text.matchAll(/(?:^|[\s`(["'])([a-z][a-z0-9_.-]{1,38}\/[a-z0-9][a-z0-9_.-]{1,60})(?=[\s`)\]"',;:]|$)/g)) {
    const candidate = m[1]!;
    // Skip obvious file paths such as `apps/desktop`, `src/main`, `docs/guide`.
    const owner = candidate.split('/')[0]!;
    if (['apps', 'src', 'docs', 'main', 'shared', 'tests', 'scripts', 'content', 'public', 'frontend', 'native', 'engine', 'crates', 'memory', 'dist', 'node_modules'].includes(owner)) {
      continue;
    }
    if (candidate.includes('.ts') || candidate.includes('.js') || candidate.includes('.md') || candidate.includes('.json')) {
      continue;
    }
    add(candidate);
  }
  return found;
}

function extractDomainsFromText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?:[:/\s)"'`]|$)/gi)) {
    const host = normalizeDomainHost(m[1]!);
    if (!host || IGNORED_DOMAINS.has(host) || seen.has(host)) continue;
    seen.add(host);
    found.push(host);
  }
  return found;
}

function extractReleaseVersions(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\bv?(\d+\.\d+\.\d+)\b/g)) {
    const v = `v${m[1]!}`;
    if (seen.has(v)) continue;
    seen.add(v);
    found.push(v);
    if (found.length >= 4) break;
  }
  return found;
}

function resolveReadableProjectName(
  project: { name: string; path: string; remoteUrl?: string | null },
): { name: string; repoSlug: string | null } | null {
  const repoSlug = project.remoteUrl ? normalizeRepoSlug(project.remoteUrl) : null;
  const rawName = project.name.trim();
  if (rawName && !isOpaqueWatchIdentifier(rawName)) {
    return { name: rawName, repoSlug };
  }
  const fromRemote = repoSlug ? repoSlug.split('/')[1] ?? '' : '';
  if (fromRemote && !isOpaqueWatchIdentifier(fromRemote)) {
    return { name: fromRemote, repoSlug };
  }
  return null;
}

function selectPrimaryBoundRepo(projectName: string, repos: readonly string[]): string | null {
  if (repos.length === 0) return null;
  const normalizedTarget = projectName.trim().toLowerCase();
  const matched = repos.find(slug => slug.split('/')[1]?.toLowerCase() === normalizedTarget);
  return matched ?? repos[0] ?? null;
}

/**
 * Extracts 3-5 grounded watch topic candidates from MEMORY.md, active projects,
 * SOUL.md, and tracked items, binding scoped repository slugs and official
 * domains per topic while filtering out opaque IDs.
 */
export function extractCandidateWatchTopics(
  input: WatchTopicExtractionInput,
): BotProactiveWatchTopic[] {
  const zh = input.isChinese === true;
  const resolvedProjects = (input.projects ?? [])
    .map(resolveReadableProjectName)
    .filter((entry): entry is { name: string; repoSlug: string | null } => entry !== null);

  const corpus = [
    input.memoryMarkdown ?? '',
    input.soulMarkdown ?? '',
    input.botDescription ?? '',
    ...resolvedProjects.map(p => `${p.name} ${p.repoSlug ?? ''}`),
    ...(input.projects ?? []).map(p => p.remoteUrl ?? ''),
    ...(input.activeItemTitles ?? []),
  ].join('\n');

  const repos = extractReposFromText(corpus).slice(0, 4);
  const domains = extractDomainsFromText(corpus).slice(0, 4);
  const versions = extractReleaseVersions(corpus);
  const preferredProject =
    resolvedProjects.find(p => p.repoSlug !== null)
    ?? resolvedProjects[0]
    ?? null;
  const cleanBotName = !isOpaqueWatchIdentifier(input.botName) ? input.botName.trim() : '';
  const primaryProjectName =
    preferredProject?.name
    || (repos[0] ? repos[0].split('/')[1]! : '')
    || cleanBotName
    || domains[0]
    || 'Project';
  const primaryBoundRepo =
    preferredProject?.repoSlug
    ?? selectPrimaryBoundRepo(primaryProjectName, repos);

  const topics: BotProactiveWatchTopic[] = [];
  const seenTitles = new Set<string>();
  const pushTopic = (topic: BotProactiveWatchTopic) => {
    const normalized = normalizeBotProactiveWatchTopic(topic, topics.length);
    if (!normalized) return;
    const key = normalized.title.toLowerCase();
    if (seenTitles.has(key) || topics.length >= BOT_PROACTIVE_WATCH_LIMITS.maxSuggestedTopics) return;
    seenTitles.add(key);
    topics.push(normalized);
  };

  // 1. Primary GitHub repository open issues & PRs (scoped strictly to primaryRepo)
  if (repos.length > 0) {
    const primaryRepo = primaryBoundRepo ?? repos[0]!;
    const primaryShort = primaryRepo.split('/')[1] ?? primaryRepo;
    pushTopic({
      id: 'topic-github-issues',
      title: zh
        ? `${primaryRepo} 未回复 Issue 与 PR`
        : `${primaryRepo} unanswered issues & PRs`,
      kind: 'github_repo',
      query: `${primaryRepo} open issues pull requests`,
      fingerprints: {
        repos: [primaryRepo],
        domains: [],
        keywords: cleanStringList([primaryRepo, primaryShort], 4, 64, false),
      },
      enabled: true,
    });
  }

  // 2. Product / project external coverage & community mentions (bound to primary project)
  pushTopic({
    id: 'topic-product-mentions',
    title: zh
      ? `${primaryProjectName} 外部报道与用户评价`
      : `${primaryProjectName} coverage & community mentions`,
    kind: 'product_mention',
    query: domains[0]
      ? `"${primaryProjectName}" (${domains[0]} OR ${primaryBoundRepo ?? 'release'})`
      : `"${primaryProjectName}" ${primaryBoundRepo ?? 'software review release'}`,
    fingerprints: {
      repos: primaryBoundRepo ? [primaryBoundRepo] : [],
      domains: domains.slice(0, 2),
      keywords: cleanStringList([
        primaryProjectName,
        ...domains.slice(0, 2),
        ...(primaryBoundRepo ? [primaryBoundRepo] : []),
        ...versions.slice(0, 1),
      ], 6, 64, false),
    },
    enabled: true,
  });

  // 3. Release feedback & version issues (bound to primary project)
  pushTopic({
    id: 'topic-release-feedback',
    title: zh
      ? `${primaryProjectName} 版本发布反馈与故障线索`
      : `${primaryProjectName} release feedback & regressions`,
    kind: 'release_watch',
    query: versions[0]
      ? `"${primaryProjectName}" ${versions[0]} feedback bug issue`
      : `"${primaryProjectName}" latest release feedback issue`,
    fingerprints: {
      repos: primaryBoundRepo ? [primaryBoundRepo] : [],
      domains: domains.slice(0, 1),
      keywords: cleanStringList([...versions.slice(0, 2), primaryProjectName], 5, 64, false),
    },
    enabled: true,
  });

  // 4. Secondary GitHub repo if present (scoped strictly to that second repo)
  const secondaryRepo = repos.find(r => r !== (primaryBoundRepo ?? repos[0]));
  if (secondaryRepo) {
    pushTopic({
      id: 'topic-github-secondary',
      title: zh
        ? `${secondaryRepo} 仓库动态与讨论`
        : `${secondaryRepo} repository issues & discussions`,
      kind: 'github_repo',
      query: `${secondaryRepo} open issues discussions`,
      fingerprints: {
        repos: [secondaryRepo],
        domains: [],
        keywords: [secondaryRepo],
      },
      enabled: true,
    });
  }

  // 5. Ecosystem / active-item / recent-session signal to ensure 3-5 rich topics (prefer human-authored items without raw UUIDs)
  const rawActiveItems = [
    ...(input.activeItemTitles ?? []),
    ...(input.recentSessionTitles ?? []),
  ].map(t => t.trim()).filter(Boolean);
  const cleanFirstHint = rawActiveItems.find(raw => {
    CANONICAL_UUID_GLOBAL.lastIndex = 0;
    const hasUuid = CANONICAL_UUID_GLOBAL.test(raw);
    CANONICAL_UUID_GLOBAL.lastIndex = 0;
    return !hasUuid && raw.length >= 4 && !isOpaqueWatchIdentifier(raw);
  });
  const activeHint = cleanFirstHint ?? rawActiveItems
    .map(raw => sanitizeProactiveWatchText(raw))
    .find(clean => clean.length >= 4 && !isOpaqueWatchIdentifier(clean));
  if (topics.length < BOT_PROACTIVE_WATCH_LIMITS.minSuggestedTopics || activeHint) {
    pushTopic({
      id: 'topic-ecosystem-updates',
      title: activeHint
        ? (zh ? `关联动态：${activeHint.slice(0, 36)}` : `Related updates: ${activeHint.slice(0, 36)}`)
        : (zh ? `${primaryProjectName} 生态与关键依赖动态` : `${primaryProjectName} ecosystem & key dependency updates`),
      kind: 'ecosystem',
      query: activeHint
        ? `${primaryProjectName} ${activeHint.slice(0, 80)}`
        : `${primaryProjectName} ecosystem updates changelog`,
      fingerprints: {
        repos: primaryBoundRepo ? [primaryBoundRepo] : [],
        domains: domains.slice(0, 1),
        keywords: cleanStringList([primaryProjectName, ...(activeHint ? [activeHint.slice(0, 32)] : [])], 5, 64, false),
      },
      enabled: true,
    });
  }

  return topics.slice(0, BOT_PROACTIVE_WATCH_LIMITS.maxSuggestedTopics);
}
