import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { checkCancelled } from '../services/download';
import { UnreadableSourceError } from '../services/extensions/acquisition';
import { object, string, type JsonObject } from '../services/service-types';
import { pathInside } from '../services/workspaces';
import { truncateByGraphemes } from '../../shared/grapheme-truncate';
import {
  isCodexScratchOrWorktreePath,
  loadCodexStoreSnapshot,
  rolloutIdFromPath,
  type CodexStoreSnapshot,
} from './codex-store';
import { directory, sourceBytes, unique, withinSource } from './files';
import type { ExternalProvider } from './providers';

export interface ExternalMessage { role: 'user' | 'assistant'; text: string; timestampMs?: number; sourceMessageId?: string; isCompactSummary?: true }
export interface ExternalTranscript {
  path: string;
  contentSha256: string;
  project?: string;
  sourceCwd?: string;
  sourceSessionId?: string;
  missingProject: boolean;
  title?: string;
  latestTimestampMs: number;
  sourceModifiedAtMs: number;
  messages: ExternalMessage[];
}
export interface ExternalTranscriptSummary {
  path: string;
  project?: string;
  sourceCwd?: string;
  sourceSessionId?: string;
  title?: string;
  latestTimestampMs: number;
  sourceModifiedAtMs: number;
}

const MAX_SOURCE_DISK_BYTES = 256 * 1024 ** 2;
const MAX_DECOMPRESSED_BYTES = 1024 * 1024 ** 2;
const SUMMARY_PEEK_DECOMPRESSED_BYTES = 512 * 1024;

export function isSupportedTranscriptFile(name: string): boolean {
  return name.endsWith('.jsonl') || name.endsWith('.jsonl.zst');
}
export function transcriptStem(path: string): string {
  return path.endsWith('.jsonl.zst') ? path.slice(0, -'.zst'.length) : path;
}
export function timestampMs(value: unknown): number | undefined {
  const result = typeof value === 'number' ? Math.trunc(value > 10_000_000_000 ? value : value * 1000) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(result) && result >= 0 && result <= 253402300799999 ? result : undefined;
}
function clipped(text: string, length: number): string {
  return truncateByGraphemes(text, length, { ellipsis: '...' });
}
export function normalizeCustomMentionLinks(text: string): string {
  return text.replace(/\[(@[^\]\r\n]+)\]\((?:plugin|app|skill):\/\/[^)\s]+\)/g, '$1');
}
export function transcriptTitle(text: string): string {
  let value = text.trimStart();
  for (;;) {
    const marker = /^<[^>\n]*\/>\s*/.exec(value)
      ?? /^<(environment_context|recommended_plugins)>[\s\S]*?<\/\1>\s*/.exec(value);
    if (!marker) break;
    value = value.slice(marker[0].length);
  }
  const firstLine = normalizeCustomMentionLinks(value.split(/\r?\n/, 1)[0]!.trim());
  return clipped(firstLine, 120);
}

const INJECTED_WRAPPER_TAGS = new Set([
  'environment_context',
  'recommended_plugins',
  'external_codex_apps_open_page',
  'send_user_message_question_reply',
  'heartbeat',
  'skill',
  'permissions_instructions',
  'collaboration_mode',
  'app-context',
  'subagent_notification',
  'turn_aborted',
  'codex_internal_context',
  'retained_context',
  'INSTRUCTIONS',
]);

/** Control wrappers source clients put around or inside user text; titles are derived from what remains. */
const CONTROL_WRAPPERS: Array<[string, string]> = [
  ['<command-message>', '</command-message>'],
  ['<command-name>', '</command-name>'],
  ['<command-args>', '</command-args>'],
  ['<local-command-caveat>', '</local-command-caveat>'],
  ['<local-command-stderr>', '</local-command-stderr>'],
  ['<local-command-stdout>', '</local-command-stdout>'],
  ['<task-notification>', '</task-notification>'],
  ['<system-reminder>', '</system-reminder>'],
  ['<ide_opened_file>', '</ide_opened_file>'],
  ['<ide_selection>', '</ide_selection>'],
];

/** Removes leading control wrappers, matching nested openings against their own closers. */
export function stripControlWrappers(text: string): string {
  let remainder = text.trimStart();
  for (;;) {
    const end = leadingWrapperEnd(remainder);
    if (end === undefined) break;
    remainder = remainder.slice(end).trimStart();
  }
  return remainder;
}
function leadingWrapperEnd(text: string): number | undefined {
  const outer = CONTROL_WRAPPERS.findIndex(wrapper => text.startsWith(wrapper[0]));
  if (outer < 0) return undefined;
  const openTags = [outer];
  let cursor = CONTROL_WRAPPERS[outer]![0].length;
  while (openTags.length) {
    const next = text.indexOf('<', cursor);
    if (next < 0) return undefined;
    const candidate = text.slice(next);
    const openIndex = CONTROL_WRAPPERS.findIndex(wrapper => candidate.startsWith(wrapper[0]));
    if (openIndex >= 0) { openTags.push(openIndex); cursor = next + CONTROL_WRAPPERS[openIndex]![0].length; continue; }
    const closeIndex = CONTROL_WRAPPERS.findIndex(wrapper => candidate.startsWith(wrapper[1]));
    if (closeIndex >= 0) {
      if (openTags.at(-1) !== closeIndex) return undefined;
      openTags.pop(); cursor = next + CONTROL_WRAPPERS[closeIndex]![1].length; continue;
    }
    cursor = next + 1;
  }
  return cursor;
}

/** A whole-message user query wrapper carries the request inside it. */
export function unwrapUserQuery(text: string): string {
  const trimmed = text.trim();
  const inner = trimmed.startsWith('<user_query>') && trimmed.endsWith('</user_query>')
    ? trimmed.slice('<user_query>'.length, -'</user_query>'.length).trim()
    : '';
  return inner || text;
}

export const IMPORTED_SESSION_FALLBACK_TITLE = 'Imported session';

/** Source clients prepend context the user never typed; such messages must not name an imported session. */
export function titleCandidate(text: string): string | undefined {
  const value = unwrapUserQuery(text).trimStart();
  if (/^# AGENTS\.md instructions(?:\s+for\s+\S+|\s*$)/m.test(value)) return undefined;
  if (/^<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>\s*$/.test(value)) return undefined;
  if (/^\[Attachment:\s*[^\]]+\]\s*$/.test(value)) return undefined;
  if (/^# Files mentioned by the user:/.test(value)) {
    const request = /^## My request:\s*([\s\S]+)$/m.exec(value);
    if (!request) return undefined;
    const cleaned = transcriptTitle(request[1]!);
    return cleaned || undefined;
  }
  const wrapper = /^<([a-zA-Z0-9_.:-]+)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/.exec(value);
  if (wrapper && INJECTED_WRAPPER_TAGS.has(wrapper[1]!)) return undefined;
  if (/^<permissions instructions>[\s\S]*<\/permissions instructions>\s*$/.test(value)) return undefined;
  const withoutGoalPrefix = value.startsWith('[Goal] ') ? value.slice('[Goal] '.length).trimStart() : value;
  const stripped = stripControlWrappers(withoutGoalPrefix);
  if (!stripped.trim()) return undefined;
  const candidate = transcriptTitle(stripped);
  return candidate || undefined;
}

/** Checks whether a Codex session_meta payload belongs to an internal review or delegated subagent thread. */
export function isAuxiliaryCodexSessionMeta(payload: JsonObject): boolean {
  if (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) return true;
  if (typeof payload.thread_source === 'string' && payload.thread_source.trim() && payload.thread_source.trim() !== 'user') return true;
  const source = payload.source;
  if (typeof source === 'string') {
    const normalized = source.trim().toLowerCase();
    if (normalized === 'subagent' || normalized === 'internal' || normalized === 'guardian' || normalized === 'guardian_review') return true;
  } else if (source && typeof source === 'object' && !Array.isArray(source)) {
    const entry = object(source);
    if ('subagent' in entry || 'internal' in entry || 'guardian' in entry) return true;
  }
  return false;
}

const stripReminders = (text: string): string => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();

export function externalText(content: unknown): { text: string; onlyToolResult: boolean } {
  if (typeof content === 'string') return { text: stripReminders(content), onlyToolResult: false };
  const rows = Array.isArray(content) ? content : [], parts: string[] = [];
  let onlyToolResult = Boolean(rows.length);
  for (const raw of rows) {
    const block = object(raw), type = string(block.type);
    if (type === 'text') {
      const text = stripReminders(string(block.text));
      if (text) { parts.push(text); onlyToolResult = false; }
    } else if (type === 'tool_use') {
      const input = object(block.input), lines = ['[external_agent_tool_call: ' + (string(block.name) || 'unknown') + ']'];
      for (const key of ['description', 'command', 'file_path', 'file']) if (string(input[key]).trim()) lines.push(key + ': ' + clipped(string(input[key]), 2000));
      if (lines.length === 1 && Object.keys(input).length) lines.push('input: ' + clipped(JSON.stringify(input), 2000));
      parts.push([...lines, '[/external_agent_tool_call]'].join('\n'));
      onlyToolResult = false;
    } else if (type === 'tool_result') {
      const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map(item => string(object(item).text)).filter(Boolean).join('\n') : '';
      parts.push((block.is_error === true ? '[external_agent_tool_result: error]' : '[external_agent_tool_result]') + '\n' + clipped(text, 4000) + '\n[/external_agent_tool_result]');
    } else if (type && type !== 'thinking') {
      parts.push('[external unsupported block: ' + type + ']');
      onlyToolResult = false;
    }
  }
  return { text: parts.map(text => text.trim()).filter(Boolean).join('\n\n'), onlyToolResult };
}

function isTextSummary(content: unknown): boolean {
  return typeof content === 'string' || (Array.isArray(content) && content.length > 0
    && content.every(block => object(block).type === 'text' && typeof object(block).text === 'string'));
}

function completeRecord(record: JsonObject): boolean {
  const metadata = record.compactMetadata;
  if (record.isMeta === true || record.isVisibleInTranscriptOnly === true || record.isPartial === true
    || record.preservedSegment != null) return false;
  if (metadata == null) return true;
  return typeof metadata === 'object' && !Array.isArray(metadata)
    && metadata.preservedSegment == null && metadata.isPartial !== true;
}

interface SourceLink {
  parent: string | undefined;
  summary?: ExternalMessage;
}

// A later message can branch from an earlier parent. Keep only source links
// while streaming and promote summaries on the final mainline after parsing.
class ImportCompactionChain {
  private tip: string | undefined;
  private pending = false;
  private sessionId: string | undefined;
  private readonly links = new Map<string, SourceLink>();

  interrupt(): void { this.pending = false; }

  advance(record: JsonObject): SourceLink | undefined {
    const pending = this.pending;
    this.pending = false;
    if (record.isSidechain === true || record.agentId != null) return;
    const marker = record.type === 'system' && record.subtype === 'compact_boundary';
    const message = record.type === 'user' || record.type === 'assistant';
    if (!marker && !message && (record.uuid == null || !('parentUuid' in record))) return;

    const session = string(record.sessionId);
    if (session && this.sessionId && session !== this.sessionId) return;
    const id = string(record.uuid);
    if (!id.trim() || id.trim() !== id || this.links.has(id)) return;

    // A full marker can reset the physical parent while retaining the logical
    // link to the previous leaf. Neither half of a pair may start a fork.
    const parent = record.parentUuid ?? record.logicalParentUuid ?? undefined;
    if (parent !== undefined && (typeof parent !== 'string' || !this.links.has(parent))) return;
    if (record.logicalParentUuid != null && record.logicalParentUuid !== parent) return;
    if (parent === undefined && (this.tip !== undefined || marker)) return;
    if (parent !== this.tip && (!message || record.isCompactSummary === true || record.isMeta === true)) return;

    const link: SourceLink = { parent };
    this.links.set(id, link);
    if (session) this.sessionId ??= session;
    this.tip = id;
    this.pending = marker && completeRecord(record);
    if (pending && record.type === 'user' && record.isCompactSummary === true && completeRecord(record)) return link;
  }

  markMainline(): void {
    let id = this.tip;
    while (id !== undefined) {
      const link = this.links.get(id)!;
      if (link.summary) link.summary.isCompactSummary = true;
      id = link.parent;
    }
  }
}

function codexAssistantText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return (Array.isArray(value) ? value : []).map(raw => {
    if (typeof raw === 'string') return raw.trim();
    const block = object(raw);
    return ['input_text', 'output_text', 'text'].includes(string(block.type)) ? string(block.text).trim() : string(block.content).trim();
  }).filter(Boolean).join('\n\n');
}

function stripLeadingCodexHarnessBlocks(raw: string): string {
  let value = raw.trimStart();
  for (;;) {
    const agentsBlock = /^# AGENTS\.md instructions(?:\s+for\s+[^\r\n]+)?\s*\r?\n+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/.exec(value)
      ?? /^<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/.exec(value)
      ?? /^<permissions instructions>[\s\S]*?<\/permissions instructions>\s*/.exec(value)
      ?? /^<(environment_context|recommended_plugins|external_codex_apps_open_page|permissions_instructions|collaboration_mode|app-context|subagent_notification|turn_aborted|heartbeat|skill|retained_context)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/.exec(value);
    if (!agentsBlock) break;
    value = value.slice(agentsBlock[0].length).trimStart();
  }
  return value.trim();
}

function formatQuestionReplyJson(rawJson: string): string {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return '';
    const parts: string[] = [];
    for (const item of parsed) {
      const entry = object(item);
      const question = string(entry.question).trim();
      const answer = Array.isArray(entry.answer)
        ? entry.answer.map(val => string(val).trim()).filter(Boolean).join(', ')
        : string(entry.answer).trim();
      if (!answer) continue;
      parts.push(question ? `> ${question}\n${answer}` : answer);
    }
    return parts.join('\n\n');
  } catch {
    return '';
  }
}

function formatResponseAnnotations(body: string): string {
  const xmlMatch = /<response-annotations>\s*([\s\S]*?)\s*<\/response-annotations>/.exec(body);
  const requestMatch = /^## My request:[ \t]*\r?\n?([\s\S]*)$/m.exec(body);
  const requestText = requestMatch ? requestMatch[1]!.trim() : '';
  const blocks: string[] = [];
  if (xmlMatch) {
    try {
      const parsed: unknown = JSON.parse(xmlMatch[1]!);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const entry = object(item);
          const quoted = string(entry.text).trim();
          const comment = string(entry.annotation).trim();
          if (quoted && comment) blocks.push(`> ${quoted}\n${comment}`);
          else if (comment) blocks.push(comment);
          else if (quoted) blocks.push(`> ${quoted}`);
        }
      }
    } catch { /* ignore malformed annotation payload */ }
  }
  if (requestText) blocks.push(requestText);
  return blocks.join('\n\n').trim();
}

/** Cleans Codex harness-injected user context while preserving real prompts, attachments, annotations, goals, and replies. */
export function sanitizeCodexUserContent(
  rawContent: unknown,
  seenObjectives: Set<string>,
): { text: string; skipForTitle: boolean } {
  const textParts: string[] = [];
  const imageNames: string[] = [];
  let imageCount = 0;

  const collectTextAndImages = (chunk: string): void => {
    const imgTagPattern = /<image\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    while ((match = imgTagPattern.exec(chunk)) !== null) {
      const attrs = match[1] ?? '';
      const pathAttr = /\bpath="([^"]+)"/.exec(attrs)?.[1];
      const nameAttr = /\bname=\[([^\]]+)\]|name="([^"]+)"/.exec(attrs);
      const label = pathAttr ? basename(pathAttr) : (nameAttr?.[1] ?? nameAttr?.[2]);
      if (label?.trim()) imageNames.push(label.trim());
    }
    const stripped = chunk.replace(/<image\b[^>]*>/gi, '').replace(/<\/image>/gi, '').trim();
    if (stripped) textParts.push(stripped);
  };

  if (typeof rawContent === 'string') {
    collectTextAndImages(rawContent);
  } else if (Array.isArray(rawContent)) {
    for (const rawBlock of rawContent) {
      if (typeof rawBlock === 'string') {
        collectTextAndImages(rawBlock);
        continue;
      }
      const block = object(rawBlock);
      const blockType = string(block.type);
      if (blockType === 'input_image') {
        imageCount++;
        continue;
      }
      if (['input_text', 'output_text', 'text'].includes(blockType)) {
        collectTextAndImages(string(block.text));
      } else if (typeof block.content === 'string') {
        collectTextAndImages(block.content);
      }
    }
  }

  let body = stripLeadingCodexHarnessBlocks(textParts.join('\n\n'));
  if (!body && imageCount === 0 && imageNames.length === 0) {
    return { text: '', skipForTitle: true };
  }

  const internalGoalMatch = /^<codex_internal_context\b[^>]*>([\s\S]*?)<\/codex_internal_context>\s*$/.exec(body);
  if (internalGoalMatch) {
    const objectiveMatch = /<objective>\s*([\s\S]*?)\s*<\/objective>/.exec(internalGoalMatch[1]!);
    const objective = objectiveMatch ? normalizeCustomMentionLinks(objectiveMatch[1]!.trim()) : '';
    if (!objective || seenObjectives.has(objective)) return { text: '', skipForTitle: true };
    seenObjectives.add(objective);
    return { text: `[Goal] ${objective}`, skipForTitle: false };
  }

  const questionReplyMatch = /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(body);
  if (questionReplyMatch) {
    const formatted = formatQuestionReplyJson(questionReplyMatch[1]!);
    return { text: formatted, skipForTitle: true };
  }

  const attachmentNames: string[] = [...imageNames];
  const referencedChats: string[] = [];

  for (let step = 0; step < 4; step++) {
    if (body.startsWith('# Files mentioned by the user:')) {
      const headerSlice = body.split(/^## My request:/m)[0] ?? body;
      const fileRegex = /^##\s+([^\r\n:]+):\s+\S+/gm;
      let fileMatch: RegExpExecArray | null;
      while ((fileMatch = fileRegex.exec(headerSlice)) !== null) {
        const fileName = fileMatch[1]?.trim();
        if (fileName) attachmentNames.push(fileName);
      }
      const reqMatch = /^## My request:[ \t]*\r?\n?([\s\S]*)$/m.exec(body);
      body = reqMatch ? reqMatch[1]!.trim() : '';
      continue;
    }
    if (body.startsWith('## Referenced chats with Codex:')) {
      const headerSlice = body.split(/^## My request:/m)[0] ?? body;
      const arrayMatch = /(\[[\s\S]*\])/.exec(headerSlice);
      if (arrayMatch) {
        try {
          const parsed: unknown = JSON.parse(arrayMatch[1]!);
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              const row = object(entry);
              const label = string(row.title).trim() || string(row.threadId).trim();
              if (label) referencedChats.push(label);
            }
          }
        } catch { /* ignore malformed reference array */ }
      }
      const reqMatch = /^## My request:[ \t]*\r?\n?([\s\S]*)$/m.exec(body);
      body = reqMatch ? reqMatch[1]!.trim() : '';
      continue;
    }
    if (body.startsWith('# Response annotations:')) {
      body = formatResponseAnnotations(body);
      continue;
    }
    break;
  }

  body = normalizeCustomMentionLinks(unwrapUserQuery(stripLeadingCodexHarnessBlocks(body))).trim();
  const dedupedAttachments = unique(attachmentNames);
  if (!dedupedAttachments.length && imageCount > 0) {
    dedupedAttachments.push(imageCount === 1 ? 'Image' : `${imageCount} images`);
  }

  const footers: string[] = [];
  if (referencedChats.length) footers.push(`[Referenced chat: ${unique(referencedChats).join(', ')}]`);
  if (dedupedAttachments.length) footers.push(`[Attachment: ${dedupedAttachments.join(', ')}]`);

  const finalParts = [body, ...footers].filter(Boolean);
  const finalText = finalParts.join('\n\n').trim();
  const skipForTitle = !body;
  return { text: finalText, skipForTitle };
}

export async function sourceProject(
  cwd: string | undefined,
  home: string,
  configRoot: string,
  providers: ExternalProvider[],
  knownProjects: string[] = [],
): Promise<{ project?: string; missingProject: boolean }> {
  const value = cwd?.trim();
  if (!value) return { missingProject: false };
  if (!isAbsolute(value)) return { missingProject: true };
  let path = resolve(value);
  try { path = await realpath(path); } catch { /* A missing project is classified below. */ }
  const root = parse(path).root, canonicalHome = await realpath(home).catch(() => resolve(home));
  const data = [configRoot, ...providers.flatMap(provider => [...provider.homeDirs, ...provider.extraDataDirs, ...provider.sessionRoots])];
  const canonicalData = await Promise.all(data.map(base => realpath(base).catch(() => resolve(base))));
  if (path === root || path === canonicalHome || canonicalData.some(base => pathInside(path, base))) return { missingProject: false };
  const roots = await Promise.all(knownProjects.filter(isAbsolute).map(async registered => ({ registered, canonical: await realpath(registered).catch(() => resolve(registered)) })));
  const codexScratch = await realpath(join(canonicalHome, 'Documents/Codex')).catch(() => join(canonicalHome, 'Documents/Codex'));
  if (pathInside(path, codexScratch) && !roots.some(candidate => pathInside(candidate.canonical, codexScratch) && pathInside(path, candidate.canonical))) {
    return { missingProject: false };
  }
  if (!await directory(path)) return { missingProject: true };
  const project = roots.filter(candidate => pathInside(path, candidate.canonical)).sort((left, right) => right.canonical.length - left.canonical.length)[0];
  return project ? { project: project.registered, missingProject: false } : { missingProject: false };
}

function validateMessages(messages: ExternalMessage[]): void {
  if (!messages.length || messages.length > 10_000) throw new Error('External session must contain 1 to 10000 readable messages');
  let total = 0;
  for (const message of messages) {
    const bytes = Buffer.byteLength(message.text);
    total += bytes;
    if (!message.text.trim() || bytes > 1024 ** 2 || total > 8 * 1024 ** 2) throw new Error('External session exceeds the engine message size limits');
    if (message.sourceMessageId !== undefined && Buffer.byteLength(message.sourceMessageId) > 1024) throw new Error('External message id is too long');
  }
}

/** Titles the source client saved for its own sessions, keyed by source session id; a missing index yields none. */
export async function sourceTitles(
  provider: ExternalProvider,
  home: string,
  signal: AbortSignal,
  codexStore?: CodexStoreSnapshot,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  for (const indexPath of provider.indexPaths) {
    checkCancelled(signal);
    const bytes = await sourceBytes(indexPath, 16 * 1024 ** 2, signal).catch(() => undefined);
    if (!bytes) continue;
    for (const line of new TextDecoder('utf-8').decode(bytes).split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row: JsonObject;
      try { row = object(JSON.parse(line)); } catch { continue; }
      const id = string(row.id), rawName = string(row.thread_name).trim();
      if (!id || !rawName) continue;
      const cleaned = titleCandidate(rawName);
      if (cleaned) titles.set(id, clipped(cleaned, 120));
    }
  }
  if (provider.id === 'codex' && codexStore) {
    for (const [id, rawTitle] of codexStore.titlesById) {
      const cleaned = titleCandidate(rawTitle) ?? clipped(normalizeCustomMentionLinks(rawTitle.trim()), 120);
      if (cleaned) titles.set(id, cleaned);
    }
  }
  return titles;
}

const FAST_TIMESTAMP_REGEX = /"timestamp"\s*:\s*(?:"([^"]{1,64})"|(\d{1,16}))/;
function extractLineTimestampFast(line: string): number | undefined {
  const match = FAST_TIMESTAMP_REGEX.exec(line);
  if (!match) return undefined;
  return match[1] !== undefined ? timestampMs(match[1]) : timestampMs(Number(match[2]));
}

function isCodexRelevantLine(line: string): boolean {
  return line.includes('session_meta')
    || line.includes('turn_context')
    || (line.includes('response_item') && line.includes('message'));
}

async function streamTranscriptLines(
  canonicalPath: string,
  compressed: boolean,
  signal: AbortSignal,
  onLine: (line: string) => void,
): Promise<{ contentSha256: string; mtimeMs: number }> {
  checkCancelled(signal);
  const handle = await open(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > MAX_SOURCE_DISK_BYTES) {
      throw new UnreadableSourceError('External source is not a regular file within the size limit');
    }
    const hash = createHash('sha256');
    let diskRead = 0;
    let decompressedBytes = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';

    const consumeDecoded = (chunk: string, final = false): void => {
      pending += chunk;
      let start = 0;
      for (;;) {
        const nl = pending.indexOf('\n', start);
        if (nl < 0) break;
        const line = nl > start && pending.charCodeAt(nl - 1) === 13 ? pending.slice(start, nl - 1) : pending.slice(start, nl);
        onLine(line);
        start = nl + 1;
      }
      pending = start > 0 ? pending.slice(start) : pending;
      if (final && pending) {
        const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        pending = '';
        onLine(line);
      }
    };

    if (!compressed) {
      while (diskRead <= MAX_SOURCE_DISK_BYTES) {
        checkCancelled(signal);
        const chunk = Buffer.alloc(Math.min(256 * 1024, MAX_SOURCE_DISK_BYTES + 1 - diskRead));
        const row = await handle.read(chunk, 0, chunk.length, null);
        if (!row.bytesRead) break;
        const slice = chunk.subarray(0, row.bytesRead);
        diskRead += row.bytesRead;
        hash.update(slice);
        consumeDecoded(decoder.decode(slice, { stream: true }));
      }
      consumeDecoded(decoder.decode(), true);
    } else {
      const sourceStream = handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 });
      const hashTap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          try {
            checkCancelled(signal);
            diskRead += chunk.length;
            if (diskRead > MAX_SOURCE_DISK_BYTES) throw new UnreadableSourceError('External source exceeds disk size limit');
            hash.update(chunk);
            callback(null, chunk);
          } catch (error) { callback(error as Error); }
        },
      });
      const lineSink = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          try {
            checkCancelled(signal);
            decompressedBytes += chunk.length;
            if (decompressedBytes > MAX_DECOMPRESSED_BYTES) throw new UnreadableSourceError('Compressed external session exceeds decoded size limit');
            consumeDecoded(decoder.decode(chunk, { stream: true }));
            callback();
          } catch (error) { callback(error as Error); }
        },
        flush(callback) {
          try {
            consumeDecoded(decoder.decode(), true);
            callback();
          } catch (error) { callback(error as Error); }
        },
      });
      await pipeline(sourceStream, hashTap, createZstdDecompress(), lineSink, { signal });
    }

    const after = await handle.stat();
    if (diskRead > MAX_SOURCE_DISK_BYTES || diskRead !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new UnreadableSourceError('External source changed while reading');
    }
    return { contentSha256: hash.digest('hex'), mtimeMs: before.mtimeMs };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function resolveCodexThreadBinding(
  rawCwd: string | undefined,
  sourceSessionId: string | undefined,
  canonicalPath: string,
  context: { home: string; configRoot: string; providers: ExternalProvider[]; knownProjects?: string[] },
  codexStore: CodexStoreSnapshot | undefined,
): Promise<{
  auxiliary: boolean;
  effectiveSourceCwd?: string;
  project?: string;
  missingProject: boolean;
  storeUpdatedAtMs?: number;
}> {
  const stem = transcriptStem(canonicalPath);
  const storeRecord = (sourceSessionId ? codexStore?.threadsById.get(sourceSessionId) : undefined)
    ?? codexStore?.threadsByStem.get(stem)
    ?? (rolloutIdFromPath(canonicalPath) ? codexStore?.threadsById.get(rolloutIdFromPath(canonicalPath)!) : undefined);

  if (storeRecord?.auxiliary || (sourceSessionId && codexStore?.excludedThreadIds.has(sourceSessionId))) {
    return { auxiliary: true, missingProject: false };
  }

  const candidateCwd = rawCwd ?? storeRecord?.cwd;
  const flags = await isCodexScratchOrWorktreePath(candidateCwd, context.home);

  if (storeRecord?.projectless) {
    const preserveSourceCwd = candidateCwd && !flags.scratch && resolve(candidateCwd) !== parse(resolve(candidateCwd)).root
      ? candidateCwd
      : undefined;
    return {
      auxiliary: false,
      ...(preserveSourceCwd ? { effectiveSourceCwd: preserveSourceCwd } : {}),
      missingProject: false,
      ...(storeRecord.updatedAtMs ? { storeUpdatedAtMs: storeRecord.updatedAtMs } : {}),
    };
  }

  if (storeRecord?.assignedProjectRoot) {
    const resolved = await sourceProject(storeRecord.assignedProjectRoot, context.home, context.configRoot, context.providers, context.knownProjects);
    const effectiveSourceCwd = (!candidateCwd || flags.worktree || flags.scratch) ? storeRecord.assignedProjectRoot : candidateCwd;
    return {
      auxiliary: false,
      effectiveSourceCwd,
      ...resolved,
      ...(storeRecord.updatedAtMs ? { storeUpdatedAtMs: storeRecord.updatedAtMs } : {}),
    };
  }

  const resolved = await sourceProject(candidateCwd, context.home, context.configRoot, context.providers, context.knownProjects);
  const effectiveSourceCwd = flags.scratch ? undefined : candidateCwd;
  return {
    auxiliary: false,
    ...(effectiveSourceCwd ? { effectiveSourceCwd } : {}),
    ...resolved,
    ...(storeRecord?.updatedAtMs ? { storeUpdatedAtMs: storeRecord.updatedAtMs } : {}),
  };
}

/** Reads only the header lines of a transcript to determine its source working directory and whether it is a top-level user conversation. */
export async function peekExternalTranscriptHeader(
  provider: ExternalProvider,
  path: string,
  signal: AbortSignal,
  codexStore?: CodexStoreSnapshot,
): Promise<{ sourceCwd?: string; auxiliary: boolean } | undefined> {
  if (!provider.format || !isSupportedTranscriptFile(path)) return undefined;
  const roots = await Promise.all(provider.sessionRoots.map(async root => ({ root, canonical: await realpath(root).catch(() => resolve(root)) })));
  const root = roots.find(entry => pathInside(resolve(path), resolve(entry.root)) || pathInside(resolve(path), entry.canonical))?.root;
  if (!root) return undefined;
  const canonical = await withinSource(path, root);

  if (provider.format === 'codex-jsonl' && codexStore) {
    const record = codexStore.threadsByStem.get(transcriptStem(canonical))
      ?? (rolloutIdFromPath(canonical) ? codexStore.threadsById.get(rolloutIdFromPath(canonical)!) : undefined);
    if (record) {
      if (record.auxiliary || codexStore.excludedThreadIds.has(record.id)) return { auxiliary: true };
      if (record.projectless) return { auxiliary: false };
      const effective = record.assignedProjectRoot ?? record.cwd;
      if (effective) return { sourceCwd: effective, auxiliary: false };
    }
  }

  const compressed = canonical.endsWith('.jsonl.zst');
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_SOURCE_DISK_BYTES) return undefined;
    let rawChunk: Buffer;
    if (!compressed) {
      const buf = Buffer.alloc(Math.min(64 * 1024, info.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      rawChunk = buf.subarray(0, bytesRead);
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      const sourceStream = handle.createReadStream({ autoClose: false, start: 0, end: Math.min(info.size, 256 * 1024) - 1 });
      const zstd = createZstdDecompress();
      await new Promise<void>((resolveDone, rejectDone) => {
        const finish = () => { sourceStream.destroy(); zstd.destroy(); resolveDone(); };
        sourceStream.on('error', rejectDone);
        zstd.on('error', () => resolveDone());
        zstd.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.length;
          if (total >= 64 * 1024) finish();
        });
        zstd.on('end', finish);
        sourceStream.pipe(zstd);
      });
      rawChunk = Buffer.concat(chunks);
    }
    const lines = new TextDecoder('utf-8', { fatal: false }).decode(rawChunk).split(/\r?\n/);
    let sessionCwd: string | undefined, turnCwd: string | undefined, claudeCwd: string | undefined, sessionId: string | undefined;
    let auxiliary = false;
    const limit = Math.min(lines.length, 25);
    for (let i = 0; i < limit; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let record: JsonObject;
      try { record = object(JSON.parse(line)); } catch { continue; }
      const kind = string(record.type), payload = object(record.payload);
      if (provider.format === 'codex-jsonl') {
        if (kind === 'session_meta') {
          if (isAuxiliaryCodexSessionMeta(payload)) { auxiliary = true; break; }
          if (typeof payload.id === 'string' && payload.id) sessionId ??= payload.id;
          if (typeof payload.cwd === 'string' && payload.cwd) sessionCwd ??= payload.cwd;
        } else if (kind === 'turn_context' && typeof payload.cwd === 'string' && payload.cwd) {
          turnCwd ??= payload.cwd;
        }
        if (sessionCwd) break;
      } else {
        if (record.isSidechain === true) { auxiliary = true; break; }
        if (typeof record.cwd === 'string' && record.cwd) { claudeCwd = record.cwd; break; }
      }
    }
    if (sessionId && codexStore?.excludedThreadIds.has(sessionId)) return { auxiliary: true };
    const stored = sessionId ? codexStore?.threadsById.get(sessionId) : undefined;
    if (stored?.projectless) return { auxiliary: false };
    const sourceCwd = provider.format === 'codex-jsonl'
      ? (stored?.assignedProjectRoot ?? sessionCwd ?? turnCwd)
      : claudeCwd;
    return { ...(sourceCwd ? { sourceCwd } : {}), auxiliary };
  } catch {
    checkCancelled(signal);
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Fast bounded summary reader for Codex transcripts during detection so multi-megabyte zstd archives do not decompress end-to-end before selection. */
export async function summarizeCodexTranscriptForDetect(
  provider: ExternalProvider,
  path: string,
  context: {
    home: string;
    configRoot: string;
    providers: ExternalProvider[];
    knownProjects?: string[];
    titles?: Map<string, string>;
    codexStore?: CodexStoreSnapshot;
  },
  signal: AbortSignal,
): Promise<ExternalTranscriptSummary | undefined> {
  if (provider.format !== 'codex-jsonl') return undefined;
  const roots = await Promise.all(provider.sessionRoots.map(async root => ({ root, canonical: await realpath(root).catch(() => resolve(root)) })));
  const root = roots.find(entry => pathInside(resolve(path), resolve(entry.root)) || pathInside(resolve(path), entry.canonical))?.root;
  if (!root || !isSupportedTranscriptFile(path)) return undefined;
  const canonicalPath = await withinSource(path, root);
  const codexStore = context.codexStore ?? await loadCodexStoreSnapshot(context.home, context.configRoot, context.providers, signal);
  const savedTitles = context.titles ?? await sourceTitles(provider, context.home, signal, codexStore);

  const preRecord = codexStore.threadsByStem.get(transcriptStem(canonicalPath))
    ?? (rolloutIdFromPath(canonicalPath) ? codexStore.threadsById.get(rolloutIdFromPath(canonicalPath)!) : undefined);
  if (preRecord?.auxiliary) return undefined;

  const compressed = canonicalPath.endsWith('.jsonl.zst');
  const handle = await open(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let mtimeMs = 0;
  let reachedEof = false;
  let sessionCwd: string | undefined, turnCwd: string | undefined, sourceSessionId: string | undefined;
  let first: string | undefined;
  let sawReadableMessage = false;
  let sawUserMessage = false;
  let auxiliary = false;
  let latest = 0;
  const seenObjectives = new Set<string>();

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_SOURCE_DISK_BYTES) return undefined;
    mtimeMs = info.mtimeMs;

    const processLine = (line: string): boolean => {
      if (auxiliary || !line.trim()) return false;
      if (!isCodexRelevantLine(line)) {
        const ts = extractLineTimestampFast(line);
        if (ts !== undefined) latest = Math.max(latest, ts);
        return false;
      }
      let record: JsonObject;
      try { record = object(JSON.parse(line)); } catch { return false; }
      const kind = string(record.type), payload = object(record.payload);
      latest = Math.max(latest, timestampMs(record.timestamp) ?? 0);
      if (kind === 'session_meta') {
        if (isAuxiliaryCodexSessionMeta(payload)) { auxiliary = true; return true; }
        if (typeof payload.cwd === 'string' && payload.cwd) sessionCwd ??= payload.cwd;
        if (typeof payload.id === 'string' && payload.id) sourceSessionId ??= payload.id;
        return false;
      }
      if (kind === 'turn_context' && typeof payload.cwd === 'string' && payload.cwd) {
        turnCwd ??= payload.cwd;
        return false;
      }
      if (kind !== 'response_item' || payload.type !== 'message' || !['user', 'assistant'].includes(string(payload.role))) {
        return false;
      }
      const role = payload.role as 'user' | 'assistant';
      if (role === 'user') {
        const cleaned = sanitizeCodexUserContent(payload.content, seenObjectives);
        if (!cleaned.text) return false;
        sawReadableMessage = true;
        sawUserMessage = true;
        if (first === undefined && !cleaned.skipForTitle) {
          const candidate = titleCandidate(cleaned.text);
          if (candidate) first = candidate;
        }
      } else {
        const text = codexAssistantText(payload.content);
        if (!text) return false;
        sawReadableMessage = true;
      }
      const knownSavedTitle = sourceSessionId ? savedTitles.get(sourceSessionId) : undefined;
      return Boolean(sawReadableMessage && (knownSavedTitle || first) && (sessionCwd || turnCwd || preRecord));
    };

    if (!compressed && info.size <= SUMMARY_PEEK_DECOMPRESSED_BYTES) {
      const buf = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      reachedEof = true;
      const text = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, bytesRead));
      for (const line of text.split(/\r?\n/)) {
        processLine(line);
        if (auxiliary) break;
      }
    } else {
      let decodedBytes = 0;
      let stoppedEarly = false;
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let pending = '';
      const feed = (chunk: string, final = false): boolean => {
        pending += chunk;
        let start = 0;
        for (;;) {
          const nl = pending.indexOf('\n', start);
          if (nl < 0) break;
          const line = nl > start && pending.charCodeAt(nl - 1) === 13 ? pending.slice(start, nl - 1) : pending.slice(start, nl);
          start = nl + 1;
          if (processLine(line)) return true;
        }
        pending = start > 0 ? pending.slice(start) : pending;
        if (final && pending) {
          const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
          pending = '';
          if (processLine(line)) return true;
        }
        return false;
      };

      if (!compressed) {
        const buf = Buffer.alloc(Math.min(SUMMARY_PEEK_DECOMPRESSED_BYTES, info.size));
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        reachedEof = bytesRead === info.size;
        stoppedEarly = feed(decoder.decode(buf.subarray(0, bytesRead)), reachedEof);
        if (!reachedEof && !preRecord?.updatedAtMs) {
          const tailBuf = Buffer.alloc(Math.min(16 * 1024, info.size));
          const tailRes = await handle.read(tailBuf, 0, tailBuf.length, Math.max(0, info.size - tailBuf.length));
          const tailLines = new TextDecoder('utf-8', { fatal: false }).decode(tailBuf.subarray(0, tailRes.bytesRead)).split(/\r?\n/);
          for (let i = tailLines.length - 1; i >= 0; i--) {
            const ts = extractLineTimestampFast(tailLines[i] ?? '');
            if (ts !== undefined) { latest = Math.max(latest, ts); break; }
          }
        }
      } else {
        const sourceStream = handle.createReadStream({ autoClose: false, highWaterMark: 128 * 1024 });
        const zstd = createZstdDecompress();
        await new Promise<void>((resolveDone, rejectDone) => {
          const finish = () => { sourceStream.destroy(); zstd.destroy(); resolveDone(); };
          sourceStream.on('error', rejectDone);
          zstd.on('error', () => resolveDone());
          zstd.on('data', (chunk: Buffer) => {
            decodedBytes += chunk.length;
            if (feed(decoder.decode(chunk, { stream: true }), false) || decodedBytes >= SUMMARY_PEEK_DECOMPRESSED_BYTES) {
              stoppedEarly = true;
              finish();
            }
          });
          zstd.on('end', () => {
            reachedEof = !stoppedEarly;
            feed(decoder.decode(), true);
            finish();
          });
          sourceStream.pipe(zstd);
        });
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }

  if (auxiliary) return undefined;
  if (!sawReadableMessage) {
    if (reachedEof) return undefined;
    try {
      const full = await readExternalTranscript(provider, canonicalPath, { ...context, titles: savedTitles, codexStore }, signal);
      return {
        path: full.path,
        ...(full.project ? { project: full.project } : {}),
        ...(full.sourceCwd ? { sourceCwd: full.sourceCwd } : {}),
        ...(full.sourceSessionId ? { sourceSessionId: full.sourceSessionId } : {}),
        ...(full.title ? { title: full.title } : {}),
        latestTimestampMs: full.latestTimestampMs,
        sourceModifiedAtMs: full.sourceModifiedAtMs,
      };
    } catch {
      checkCancelled(signal);
      return undefined;
    }
  }

  const binding = await resolveCodexThreadBinding(sessionCwd ?? turnCwd, sourceSessionId, canonicalPath, context, codexStore);
  if (binding.auxiliary) return undefined;

  const savedTitle = sourceSessionId ? savedTitles.get(sourceSessionId) : undefined;
  const resolvedTitle = savedTitle
    || (first ? transcriptTitle(first) : undefined)
    || (sawUserMessage ? IMPORTED_SESSION_FALLBACK_TITLE : undefined);

  return {
    path: canonicalPath,
    ...(binding.project ? { project: binding.project } : {}),
    ...(binding.effectiveSourceCwd && binding.effectiveSourceCwd.length <= 4096 ? { sourceCwd: binding.effectiveSourceCwd } : {}),
    ...(sourceSessionId && sourceSessionId.length <= 128 ? { sourceSessionId } : {}),
    ...(resolvedTitle && Buffer.byteLength(resolvedTitle) <= 4096 ? { title: resolvedTitle } : {}),
    latestTimestampMs: binding.storeUpdatedAtMs ?? (latest || mtimeMs),
    sourceModifiedAtMs: mtimeMs,
  };
}

export async function readExternalTranscript(
  provider: ExternalProvider,
  path: string,
  context: {
    home: string;
    configRoot: string;
    providers: ExternalProvider[];
    knownProjects?: string[];
    titles?: Map<string, string>;
    codexStore?: CodexStoreSnapshot;
  },
  signal: AbortSignal,
): Promise<ExternalTranscript> {
  if (!provider.format) throw new Error('This provider has no supported transcript format');
  const roots = await Promise.all(provider.sessionRoots.map(async root => ({ root, canonical: await realpath(root).catch(() => resolve(root)) })));
  const root = roots.find(entry => pathInside(resolve(path), resolve(entry.root)) || pathInside(resolve(path), entry.canonical))?.root;
  if (!root || !isSupportedTranscriptFile(path)) throw new Error('Session path is outside this provider archive');
  path = await withinSource(path, root);
  const compressed = path.endsWith('.jsonl.zst');
  const codexStore = provider.format === 'codex-jsonl'
    ? (context.codexStore ?? await loadCodexStoreSnapshot(context.home, context.configRoot, context.providers, signal))
    : undefined;
  const savedTitles = context.titles ?? await sourceTitles(provider, context.home, signal, codexStore);

  let cwd: string | undefined, sessionCwd: string | undefined, turnCwd: string | undefined, sourceSessionId: string | undefined;
  let title: string | undefined, aiTitle: string | undefined, first: string | undefined, latest = 0;
  let auxiliary = false;
  const seenObjectives = new Set<string>();
  const messages: ExternalMessage[] = [];
  const compaction = provider.format === 'claude-jsonl' ? new ImportCompactionChain() : undefined;

  const { contentSha256, mtimeMs: mtime } = await streamTranscriptLines(path, compressed, signal, line => {
    if (auxiliary || !line.trim()) return;
    if (provider.format === 'codex-jsonl' && !isCodexRelevantLine(line)) {
      const ts = extractLineTimestampFast(line);
      if (ts !== undefined) latest = Math.max(latest, ts);
      return;
    }
    let record: JsonObject;
    try { record = object(JSON.parse(line)); } catch { compaction?.interrupt(); return; }
    const kind = string(record.type), payload = object(record.payload);
    if (provider.format === 'codex-jsonl') {
      if (kind === 'session_meta') {
        if (isAuxiliaryCodexSessionMeta(payload)) { auxiliary = true; return; }
        if (typeof payload.cwd === 'string' && payload.cwd) sessionCwd ??= payload.cwd;
        if (typeof payload.id === 'string' && payload.id) sourceSessionId ??= payload.id;
      }
      if (kind === 'turn_context' && typeof payload.cwd === 'string' && payload.cwd) turnCwd ??= payload.cwd;
      latest = Math.max(latest, timestampMs(record.timestamp) ?? 0);
      if (kind !== 'response_item' || payload.type !== 'message' || !['user', 'assistant'].includes(string(payload.role))) return;
      const role = payload.role as 'user' | 'assistant';
      const cleaned = role === 'user'
        ? sanitizeCodexUserContent(payload.content, seenObjectives)
        : { text: codexAssistantText(payload.content), skipForTitle: true };
      if (!cleaned.text) return;
      const timestamp = timestampMs(record.timestamp), id = string(payload.id);
      messages.push({
        role,
        text: cleaned.text,
        ...(timestamp === undefined ? {} : { timestampMs: timestamp }),
        ...(id ? { sourceMessageId: id } : {}),
      });
      if (first === undefined && role === 'user' && !cleaned.skipForTitle) {
        const candidate = titleCandidate(cleaned.text);
        if (candidate && !candidate.startsWith('[external unsupported block: ')) first = candidate;
      }
    } else {
      if (cwd === undefined && typeof record.cwd === 'string') cwd = record.cwd;
      if (typeof record.sessionId === 'string') sourceSessionId ??= record.sessionId;
      if (kind === 'custom-title' && string(record.customTitle).trim()) title = string(record.customTitle).trim();
      if (kind === 'ai-title' && string(record.aiTitle).trim()) aiTitle = string(record.aiTitle).trim();
      const paired = compaction?.advance(record);
      if (!['user', 'assistant'].includes(kind) || record.isMeta === true || record.isSidechain === true) return;
      const body = object(record.message), content = Object.keys(body).length ? body.content : record.content;
      const rendered = externalText(content);
      if (!rendered.text) return;
      const timestamp = timestampMs(record.timestamp) ?? (typeof record.timestamp_ms === 'number' ? timestampMs(record.timestamp_ms) : undefined);
      const id = string(body.id) || string(record.uuid);
      latest = Math.max(latest, timestamp ?? 0);
      const role: 'user' | 'assistant' = kind === 'assistant' || rendered.onlyToolResult ? 'assistant' : 'user';
      messages.push({
        role,
        text: role === 'user' ? unwrapUserQuery(rendered.text) : rendered.text,
        ...(timestamp === undefined ? {} : { timestampMs: timestamp }),
        ...(id ? { sourceMessageId: id } : {}),
      });
      if (paired && (body.role === undefined || body.role === 'user') && isTextSummary(content)) {
        paired.summary = messages.at(-1)!;
      }
      if (first === undefined && role === 'user') {
        const candidate = titleCandidate(messages.at(-1)!.text);
        if (candidate && !candidate.startsWith('[external unsupported block: ')) first = candidate;
      }
    }
    if (messages.length > 10_000) throw new Error('External session has too many messages');
  });

  if (auxiliary) throw new Error('External session is an internal review or subagent thread');

  let projectResolution: { project?: string; missingProject: boolean };
  let effectiveSourceCwd: string | undefined;
  let storeUpdatedAtMs: number | undefined;
  if (provider.format === 'codex-jsonl') {
    const binding = await resolveCodexThreadBinding(sessionCwd ?? turnCwd, sourceSessionId, path, context, codexStore);
    if (binding.auxiliary) throw new Error('External session is an internal review or subagent thread');
    projectResolution = { ...(binding.project ? { project: binding.project } : {}), missingProject: binding.missingProject };
    effectiveSourceCwd = binding.effectiveSourceCwd;
    storeUpdatedAtMs = binding.storeUpdatedAtMs;
  } else {
    projectResolution = await sourceProject(cwd, context.home, context.configRoot, context.providers, context.knownProjects);
    effectiveSourceCwd = cwd;
  }

  validateMessages(messages);
  compaction?.markMainline();
  const sawUser = messages.some(message => message.role === 'user');
  const savedTitle = sourceSessionId ? savedTitles.get(sourceSessionId) : undefined;
  const resolvedTitle = title || aiTitle || savedTitle
    || (first ? transcriptTitle(first) : undefined) || (sawUser ? IMPORTED_SESSION_FALLBACK_TITLE : undefined);
  if (resolvedTitle && Buffer.byteLength(resolvedTitle) > 4096) throw new Error('External session title is too long');

  return {
    path,
    contentSha256,
    ...projectResolution,
    ...(effectiveSourceCwd && effectiveSourceCwd.length <= 4096 ? { sourceCwd: effectiveSourceCwd } : {}),
    ...(sourceSessionId && sourceSessionId.length <= 128 ? { sourceSessionId } : {}),
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    latestTimestampMs: latest || storeUpdatedAtMs || mtime,
    sourceModifiedAtMs: mtime,
    messages,
  };
}

export function importedThreadId(canonicalPath: string, sha256: string): string {
  const bytes = createHash('sha256').update('klaus-external-session-v1\0' + canonicalPath + '\0' + sha256).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 0x50;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const text = bytes.toString('hex');
  return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20)].join('-');
}
