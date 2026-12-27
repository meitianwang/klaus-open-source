import { antigravityEditMetadata } from '../services/antigravity-input';
import { randomUUID } from 'node:crypto';
import { writeFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Json } from '../ipc/contract';
import { object } from '../ipc/arguments';
import { IpcHandlerError } from '../ipc/registry';

import { DELEGATION_TAG_OPEN, parseDelegationEnvelope, stripTrailingHostSystemReminders } from '../../contracts/thread-delegation';
import { presentUserInput } from '../../contracts/steer-marker';

export type RewindPlan = { numTurns: number; text: string; displayMetadata: Json };

export function rawHistoryMessages(reply: unknown): Json[] {
  const value = object(reply), rows = value?.history ?? value?.messages;
  if (!Array.isArray(rows) || rows.some(row => !object(row))) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid conversation history');
  return rows;
}

/** The engine's message-uuid → turn-id map from a `session/history` reply. */
export function historyTurnIds(reply: unknown): Record<string, string> {
  const raw = object(object(reply)?.historyTurnIds);
  const out: Record<string, string> = {};
  for (const [uuid, turnId] of Object.entries(raw ?? {})) {
    if (typeof turnId === 'string' && turnId) out[uuid] = turnId;
  }
  return out;
}

/**
 * Whether a raw user message carries only host-injected system-reminder blocks
 * (additional context rather than user-authored turn input).
 */
function isAdditionalContextOnlyUserRow(row: Record<string, Json>): boolean {
  if (!Array.isArray(row.content) || row.content.length === 0) return false;
  return row.content.every(block => {
    const part = object(block);
    return part?.type === 'text' && part.harnessEnvelope === 'system-reminder';
  });
}

/** Whether a raw user message is a structured answer to a pending question tool call. */
function isQuestionAnswerUserRow(row: Record<string, Json>): boolean {
  return (row.questionAnswer !== undefined && row.questionAnswer !== null)
    || (row.question_answer !== undefined && row.question_answer !== null);
}

/**
 * Indices of messages that open a real user turn, matching the engine's
 * `user_turn_boundaries_with_turns` definition so rewind planning and edit
 * targeting agree with conversation rollback and pre-turn file checkpoints.
 *
 * Excludes meta rows, structured question answers, additional-context-only rows,
 * steered injections, and any follow-up user row sharing an already-opened or
 * already-outputting `turnId`.
 */
export function realUserTurnIndices(messages: Json[], turnIds: Record<string, string> = {}): number[] {
  const indices: number[] = [];
  const seenTurnIds = new Set<string>();
  const turnHasOutput = new Set<string>();
  for (let index = 0; index < messages.length; index++) {
    const row = object(messages[index]);
    if (!row) continue;
    const uuid = typeof row.uuid === 'string' ? row.uuid : '';
    const turnId = uuid ? turnIds[uuid] : undefined;
    if (row.type === 'assistant' || row.type === 'tool_result') {
      if (turnId) turnHasOutput.add(turnId);
      continue;
    }
    if (row.type !== 'user' || row.isMeta === true) continue;
    if (isQuestionAnswerUserRow(row) || isAdditionalContextOnlyUserRow(row)) continue;
    const displayMetadata = uuid ? userDisplayMetadata(messages, uuid) : null;
    if (isSteeredRow(messages[index], displayMetadata)) continue;
    if (turnId) {
      if (seenTurnIds.has(turnId) || turnHasOutput.has(turnId)) continue;
      seenTurnIds.add(turnId);
    }
    indices.push(index);
  }
  return indices;
}

export function planRewind(messages: Json[], uuid: string, turnIds: Record<string, string> = {}): RewindPlan | string {
  const index = messages.findIndex(message => object(message)?.uuid === uuid);
  if (index < 0) return 'uuid-not-found';
  const row = object(messages[index]);
  if (row?.type !== 'user' || row.isMeta === true) return 'not-a-user-message';
  const boundaries = realUserTurnIndices(messages, turnIds);
  const exactPos = boundaries.indexOf(index);
  let numTurns: number;
  if (exactPos >= 0) {
    numTurns = boundaries.length - exactPos;
  } else {
    let ownerPos = -1;
    for (let i = boundaries.length - 1; i >= 0; i--) {
      if (boundaries[i]! < index) { ownerPos = i; break; }
    }
    numTurns = ownerPos >= 0
      ? boundaries.length - ownerPos
      : Math.max(1, boundaries.filter(pos => pos > index).length);
  }
  const displayMetadata = userDisplayMetadata(messages, uuid);
  const displayText = object(displayMetadata)?.displayText;
  return { numTurns, displayMetadata,
    text: typeof displayText === 'string' && displayText.trim() ? displayText.trim() : userTextWithoutSteerMarker(row.content, displayMetadata) };
}

/**
 * Plan a rewind directly from the engine's active `session/history` snapshot when possible.
 *
 * After a compaction, messages strictly after the last `compact_boundary` preserve the exact
 * same trailing user-turn count as the full rollout (matching the engine's `post_boundary_turns`),
 * so recent rewinds can avoid flushing and re-reading multi-megabyte original rollouts.
 * Returns `'needs-original-history'` whenever the target predates compaction or its owning turn
 * cannot be resolved within the active post-compaction suffix.
 */
export function planRewindFromActiveHistory(
  messages: Json[],
  messageUuid: string,
  turnIds: Record<string, string> = {},
  turnId = '',
): { targetUuid: string; plan: RewindPlan } | 'needs-original-history' | string {
  let lastBoundaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (object(messages[i])?.type === 'compact_boundary') { lastBoundaryIdx = i; break; }
  }
  if (lastBoundaryIdx < 0) {
    let targetUuid = messageUuid;
    let plan = planRewind(messages, targetUuid, turnIds);
    if (plan === 'uuid-not-found' && turnId) {
      const resolved = userMessageUuidForTurn(messages, turnIds, turnId);
      if (resolved) { targetUuid = resolved; plan = planRewind(messages, resolved, turnIds); }
    }
    return typeof plan === 'string'
      ? (plan === 'uuid-not-found' ? 'needs-original-history' : plan)
      : { targetUuid, plan };
  }
  const postBoundary = messages.slice(lastBoundaryIdx + 1);
  let targetUuid = messageUuid;
  let localIndex = postBoundary.findIndex(message => object(message)?.uuid === targetUuid);
  if (localIndex < 0 && turnId) {
    const resolved = userMessageUuidForTurn(postBoundary, turnIds, turnId);
    if (resolved) {
      targetUuid = resolved;
      localIndex = postBoundary.findIndex(message => object(message)?.uuid === resolved);
    }
  }
  if (localIndex < 0) return 'needs-original-history';
  const row = object(postBoundary[localIndex]);
  if (row?.type !== 'user' || row.isMeta === true) return 'not-a-user-message';
  const boundaries = realUserTurnIndices(postBoundary, turnIds);
  const exactPos = boundaries.indexOf(localIndex);
  let ownerPos = -1;
  if (exactPos < 0) {
    for (let i = boundaries.length - 1; i >= 0; i--) {
      if (boundaries[i]! < localIndex) { ownerPos = i; break; }
    }
  }
  if (exactPos < 0 && ownerPos < 0) return 'needs-original-history';
  const numTurns = exactPos >= 0 ? boundaries.length - exactPos : boundaries.length - ownerPos;
  const displayMetadata = userDisplayMetadata(messages, targetUuid);
  const displayText = object(displayMetadata)?.displayText;
  return {
    targetUuid,
    plan: {
      numTurns,
      displayMetadata,
      text: typeof displayText === 'string' && displayText.trim()
        ? displayText.trim()
        : userTextWithoutSteerMarker(row.content, displayMetadata),
    },
  };
}

/** The user's words from a content array, with a steer history marker block removed. */
function userTextWithoutSteerMarker(content: Json | undefined, metadata?: Json): string {
  const blocks = presentUserInput(content, metadata).content;
  return contentText(blocks).trim();
}

function contentText(value: Json | undefined): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.map(block => { const row = object(block); return row?.type === 'text' && typeof row.text === 'string' ? row.text : ''; }).join('') : '';
}

/**
 * What an edit of one user message has to know before it can be applied.
 *
 * `input` is null when the caller supplied a media manifest: the replacement turn is
 * then built by the same attachment pipeline a normal send uses, which reads files and
 * so lives in the service rather than in this pure planner.
 */
export type EditPlan = { numTurns: number; input: Json | null; displayMetadata: Json; uuid: string };

/**
 * What the composer needs to refill itself from one already-sent user message.
 *
 * `attachments` is every file that message carried, as pool paths, and `text` is the
 * user's own wording. Deliberately NOT a ready-made `media` manifest: the renderer puts
 * these back into the composer as ordinary pending attachments and lets the normal send
 * pipeline re-classify them (inline image vs. path reference), so an edited message is
 * assembled exactly like a freshly composed one instead of by a second rule.
 */
export type EditPrepare = { messageUuid: string; text: string; displayMetadata: Json; attachments: Json[] };

/**
 * The trailing reference block a send appends for non-inline attachments
 * (`Attached:\n- <path>`). It is model-facing plumbing, so it is read back out as
 * attachments and stripped from the refilled prose.
 */
const ATTACHED_REFERENCE_BLOCK = /(?:^|\n)\n*(Attached(?: media files)?):\n((?:- [^\n]+\n?)+)$/;

function peelAttachedReferences(text: string, absoluteOnly = false): { text: string; entries: { path: string; name?: string }[] } {
  const entries: { path: string; name?: string }[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const match = ATTACHED_REFERENCE_BLOCK.exec(text);
    if (!match) break;
    const blockEntries = (match?.[2] ?? '').split('\n').filter(line => line.startsWith('- ')).flatMap(line => {
      const path = line.slice(2).trim();
      if (!path) return [];
      const named = match?.[1] === 'Attached media files' && /^(.+) \(([^/\\]+)\)$/.exec(path);
      return [named && isAbsolute(named[1]!) ? { path: named[1]!, name: named[2]! } : { path }];
    });
    if (absoluteOnly && (!blockEntries.length || !blockEntries.every(entry => isAbsolute(entry.path)))) break;
    entries.unshift(...blockEntries);
    text = text.slice(0, match.index).trimEnd();
  }
  return { text, entries };
}

/** Attachment paths named by that reference block, in the order they were sent. */
export function attachedReferencePaths(text: string): string[] {
  return peelAttachedReferences(text).entries.map(entry => entry.path);
}

/** The reference block removed, so a refill carries prose only. */
export function withoutAttachedReferenceBlock(text: string): string {
  return peelAttachedReferences(text).text.trimEnd();
}

function fileNameOf(path: string, fallback?: string): string {
  if (fallback) return fallback;
  return path.split(/[\\/]/).filter(Boolean).pop() || 'attachment';
}

/**
 * Rebuild one sent user message as a composer payload, from the PROJECTED history row
 * (the shape the renderer draws) plus the engine's own display envelope.
 *
 * Attachments come from two places because a send splits them: inline images and PDFs
 * became real content blocks, which the projection turns into pool paths, while every
 * other file was named by path inside the model-visible text and has no block at all.
 *
 * Text prefers the recorded `displayText` — what the user actually typed — and falls
 * back to the model-visible text with the reference block stripped. Refilling the
 * unstripped text would show the user a list of upload paths they never wrote.
 */
export function editPrepareFromRow(uuid: string, row: Record<string, Json> | undefined, displayMetadata: Json): EditPrepare {
  const blocks = Array.isArray(row?.contentBlocks) ? row!.contentBlocks as Json[] : [];
  const attachments: Json[] = [];
  const seen = new Set<string>();
  const add = (path: string, name?: string, mimeType?: string, originalPath?: string): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    if (originalPath) seen.add(originalPath);
    attachments.push({ path, name: fileNameOf(path, name),
      ...(mimeType ? { mimeType } : {}), ...(originalPath ? { originalPath } : {}) });
  };
  const rawText = stripTrailingHostSystemReminders(typeof row?.text === 'string' ? row.text : '');
  const recovered = peelAttachedReferences(rawText, true);
  const referenced = recovered.entries;
  const referenceNames = new Map(referenced.map(entry => [entry.path, entry.name]));
  for (const block of blocks) {
    const record = object(block);
    if (record?.type !== 'image' && record?.type !== 'document' && record?.type !== 'media') continue;
    add(typeof record.path === 'string' ? record.path : '',
      typeof record.filename === 'string' && record.filename ? record.filename : referenceNames.get(String(record.path)),
      typeof record.mimeType === 'string' ? record.mimeType : undefined);
  }
  // The display envelope records ordinary files even when later request context
  // follows their model-facing path block. Preserve their names and paths.
  const reconciledMetadata = antigravityEditMetadata(row, displayMetadata);
  const metadata = object(reconciledMetadata);
  if (Array.isArray(metadata?.attachments)) for (const value of metadata.attachments) {
    const attachment = object(value);
    if (typeof attachment?.path !== 'string' || !isAbsolute(attachment.path)) continue;
    add(attachment.path, typeof attachment.name === 'string' ? attachment.name : undefined,
      typeof attachment.mimeType === 'string' ? attachment.mimeType : undefined,
      typeof attachment.originalPath === 'string' && isAbsolute(attachment.originalPath) ? attachment.originalPath : undefined);
  }
  const hasReferenceBlock = referenced.length > 0;
  if (hasReferenceBlock) for (const { path, name } of referenced) add(path, name);
  const displayText = displayMetadataText(reconciledMetadata);
  const text = (typeof metadata?.displayText === 'string' ? displayText : undefined)
    ?? (parseDelegationEnvelope(rawText)?.input
      || (hasReferenceBlock ? recovered.text : rawText.trim()));
  return { messageUuid: uuid, text, displayMetadata: reconciledMetadata, attachments };
}

/**
 * Whether a raw history row is a user message the host steered into a running turn.
 *
 * Provider-invisible presentation owns modern attribution. Historical rows without
 * it retain compatibility with the exact leading marker shape.
 */
export function isSteeredRow(message: Json | undefined, metadata?: Json): boolean {
  const row = object(message);
  const presentation = metadata ?? row?.localRender;
  const steered = presentUserInput(row?.content, presentation).steered;
  return object(presentation)?.inputPresentation !== undefined ? steered : row?.steered === true || steered;
}

/**
 * Resolve which message an edit names, and check the recency rule, in ONE place.
 *
 * `messageUuid` empty means "the message that started `turnId`" — see
 * `userMessageUuidForTurn` for why the renderer sometimes only has the turn. Both the
 * prepare read and the resend go through this, so a message the host would refuse to
 * resend is never offered for editing in the first place.
 *
 * The recency rule is measured in TURN OPENERS rather than in user rows:
 * "the last user message" is the message that started the most recent turn with a
 * non-empty opening input. A user row steered into an already-running turn (the
 * host's `session/steer`, `delivery:"user"`) is an injection, not an opener, so it
 * neither blocks an older opener from being the editable one nor is itself editable;
 * it lives inside a turn whose `params.input` stays empty.
 *
 * Returns a reason string on refusal, matching this module's convention.
 */
export function resolveEditTarget(
  messages: Json[], turnIds: Record<string, string>, messageUuid: string, turnId?: string,
): { uuid: string; index: number } | string {
  const isUser = (message: Json): boolean => { const row = object(message); return row?.type === 'user' && row.isMeta !== true; };
  const boundaries = realUserTurnIndices(messages, turnIds);
  const boundarySet = new Set(boundaries);
  const uuid = messageUuid || userMessageUuidForTurn(messages, turnIds, turnId ?? '');
  if (!uuid) return messageUuid ? 'uuid-not-found' : 'turn-not-in-history';
  const index = messages.findIndex(message => object(message)?.uuid === uuid);
  if (index < 0) return 'uuid-not-found';
  if (!isUser(messages[index]!)) return 'not-a-user-message';
  // Only a real user turn opener is editable; mid-turn steers, question answers,
  // additional-context rows, and secondary rows in the same turn are not openers.
  if (!boundarySet.has(index)) return 'not-the-last-message';
  // Refuse when any real turn AFTER the target's own opened: editing would discard
  // that later turn. Mid-turn injections open nothing, so they do not block the edit.
  if (boundaries[boundaries.length - 1] !== index) return 'not-the-last-message';
  return { uuid, index };
}

/** The `localRender` envelope the engine stored for one message uuid, or null. */
export function userDisplayMetadata(messages: Json[], uuid: string): Json {
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = object(messages[index]);
    if (row?.type !== 'system' || row.subtype !== 'user_display' || typeof row.text !== 'string') continue;
    try {
      const display = object(JSON.parse(row.text));
      if (display?.messageUuid === uuid && object(display.localRender)) return display.localRender!;
    } catch { /* An unrelated malformed envelope cannot authorize an edit. */ }
  }
  return null;
}

/** The user-facing wording a display envelope recorded, or '' when it has none. */
function displayMetadataText(displayMetadata: Json): string {
  const displayText = object(displayMetadata)?.displayText;
  return typeof displayText === 'string' && displayText.trim() ? displayText.trim() : '';
}

/**
 * Resolve a turn id to the uuid of the user message that started it, or ''.
 *
 * The renderer cannot always name the message it wants to edit. A turn the user
 * stopped never hands its partial output to the history layer, so the bubble on
 * screen is the optimistic one the renderer drew itself — and the engine generates
 * that message's uuid, with no event carrying it back. What the renderer DOES have is
 * the turn id, which the live layer stamps on every unit of the turn in flight, and
 * which the engine's own `historyTurnIds` map keys by message uuid. So the turn id is
 * a precise handle on exactly one message.
 *
 * Deliberately NOT "the newest user message": a send that failed before reaching the
 * engine leaves an optimistic bubble with no persisted counterpart, and guessing there
 * would truncate a different, real message. An unresolved turn refuses instead.
 */
export function userMessageUuidForTurn(messages: Json[], turnIds: Record<string, string>, turnId: string): string {
  if (!turnId) return '';
  for (const index of realUserTurnIndices(messages, turnIds)) {
    const row = object(messages[index]);
    const uuid = typeof row?.uuid === 'string' ? row.uuid : '';
    if (uuid && turnIds[uuid] === turnId) return uuid;
  }
  return '';
}

/**
 * Plan an edit of the LAST user message.
 *
 * Anything but the most recent message is refused ("Only the most recent message
 * can be edited."), and so is an edit while a turn is in
 * progress. The caller enforces the in-progress half because only the host knows
 * the live turn state; the recency half is decided here, where the history is.
 *
 * With no `media`, the replacement input reuses the ORIGINAL message's content blocks
 * and swaps only its first text part
 * (`input.map((part, i) => i !== textIndex ? part : {...part, text: next})`). That is
 * what keeps an edit of a message that carried images from silently dropping them,
 * since the image blocks are passed through untouched rather than rebuilt from the
 * edited text. A bare-string input (what `send` writes for a text-only message, so
 * the engine's own echo stays verbatim) becomes the edited string, matching that
 * shape rather than promoting it to a one-element array.
 *
 * A `media` array means the caller owns the whole replacement payload — it edited the
 * message in the composer, where attachments can be added and removed — so the
 * original blocks are NOT carried over: keeping them would re-send an attachment the
 * user just removed.
 *
 * Returns a reason STRING instead of a plan on refusal, so the caller can surface it
 * without inventing an error class per case.
 */
export function planEditResend(messages: Json[], uuid: string, text: string, media?: Json[], turnIds: Record<string, string> = {}): EditPlan | string {
  const target = resolveEditTarget(messages, turnIds, uuid);
  if (typeof target === 'string') return target;
  const { index } = target;
  // Both conversation rollback and pre-turn file checkpoints are anchored to real
  // user-turn boundaries, so mid-turn steers, structured question answers, and
  // additional-context rows inside the target turn do not inflate `numTurns`.
  const boundaries = realUserTurnIndices(messages, turnIds);
  const boundaryPos = boundaries.indexOf(index);
  const numTurns = boundaryPos >= 0 ? boundaries.length - boundaryPos : 1;
  const displayMetadata = userDisplayMetadata(messages, uuid);
  const content = object(messages[index])?.content;
  const rawOriginal = Array.isArray(content)
    ? content.filter(block => object(block)?.harnessEnvelope !== 'system-reminder')
    : null;
  const original = rawOriginal && rawOriginal.length > 0 ? rawOriginal : null;
  const textIndex = original ? original.findIndex(block => object(block)?.type === 'text') : -1;
  const input: Json | null = Array.isArray(media)
    ? null
    : original === null
      ? text
      : textIndex < 0
        ? original
        : original.map((block, position) => position === textIndex && object(block)?.type === 'text' ? { ...object(block)!, text } : block);
  return { numTurns, input, displayMetadata, uuid };
}

/** Text export includes user-visible dialogue and tool results in their original order. */
export function renderThreadText(messages: Json[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const row = object(message), kind = row?.type ?? row?.role;
    const label = kind === 'user' ? 'User' : kind === 'assistant' ? 'Assistant' : kind === 'tool_result' ? 'Tool result' : undefined;
    if (!label || !row) continue;
    const text = exportMessageText(row, typeof row.uuid === 'string' ? userDisplayMetadata(messages, row.uuid) : undefined);
    if (text) lines.push(`${label}:\n${text}`);
  }
  return lines.join('\n\n');
}

function exportMessageText(row: Record<string, Json>, metadata?: Json): string {
  const content = row.content ?? row.contentBlocks;
  const isUser = (row.type ?? row.role) === 'user';
  const rawStripped = isUser ? presentUserInput(content, metadata ?? row.localRender).content : content;
  const stripped = Array.isArray(rawStripped)
    ? rawStripped.filter(block => object(block)?.harnessEnvelope !== 'system-reminder')
    : rawStripped;
  const extracted = stripped !== undefined ? contentText(stripped) : typeof row.text === 'string' ? row.text : '';
  return foldDelegationText(isUser ? stripTrailingHostSystemReminders(extracted) : extracted).trim();
}

/**
 * Replace a delegation envelope with the prose it carries, for user-facing export.
 *
 * An exported conversation is a document the user keeps, so it must read like the
 * conversation did — the same folding the transcript applies. Without it, a
 * conversation that was started by another conversation exports as raw
 * `<klaus-delegation>` markup, and `defaultExportFileName` derives a file name from
 * that markup.
 *
 * Only an EXACT single envelope is folded, matching the renderer's rule: text that
 * merely contains the tag inside other prose is left intact, because silently
 * dropping part of an exported conversation is worse than showing a wrapper.
 */
function foldDelegationText(text: string): string {
  if (!text.includes(DELEGATION_TAG_OPEN)) return text;
  const parsed = parseDelegationEnvelope(text.trim());
  return parsed ? parsed.input : text;
}

/** Keep the save dialog name anchored to the conversation's first user message. */
export function defaultExportFileName(messages: Json[]): string {
  const first = messages.map(object).find(row => (row?.type ?? row?.role) === 'user');
  const base = [...(first ? exportMessageText(first, typeof first.uuid === 'string' ? userDisplayMetadata(messages, first.uuid) : undefined) : '')].slice(0, 50).join('');
  const name = base.replace(/[^\p{Alphabetic}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
  return `${name || 'klaus-session'}.txt`;
}

export async function exportThread(deps: {
  read(): Promise<Json[]>;
  directory(): Promise<string>;
  choosePath(defaultPath: string): Promise<string | undefined>;
  assertCurrent?(): void;
}): Promise<Json> {
  const messages = await deps.read(), body = renderThreadText(messages);
  if (!body.trim()) return { ok: false, error: 'export_session_empty' };
  const picked = await deps.choosePath(join(await deps.directory(), defaultExportFileName(messages)));
  if (!picked) return { ok: false, canceled: true };
  if (!isAbsolute(picked)) throw new IpcHandlerError('INVALID_EXPORT_PATH', 'The save dialog did not return an absolute path');
  const path = picked.toLowerCase().endsWith('.txt') ? picked : picked + '.txt';
  const temporary = join(dirname(path), `.klaus-export-${randomUUID()}.tmp`);
  try { deps.assertCurrent?.(); await writeFile(temporary, body, { flag: 'wx', mode: 0o600 }); deps.assertCurrent?.(); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  return { ok: true, filePath: path, fileName: basename(path), url: pathToFileURL(path).href };
}
