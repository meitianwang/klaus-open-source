import { isNativeMediaSource, mediaInputMime } from '../../../shared/media-input';
import { truncateByGraphemes } from '../../../shared/grapheme-truncate';
import { timingSafeEqual } from 'node:crypto';
import { MODEL_SOURCES, validModelSelection } from '../session-store';
import type { IncomingHttpHeaders } from 'node:http';
import { object, string, type JsonObject } from '../service-types';
import type { Json } from '../../ipc/contract';
import { decodeBinary } from '../../ipc/binary';
import { uploadLimit, uploadMime } from '../attachments';

export const MOBILE_BODY_LIMIT = 28 * 1024 * 1024;
export const MOBILE_FEATURES: JsonObject = {
  sendMessage: true, permissionControl: true, sessionManagement: true, desktopState: true,
  stopGeneration: true, workdirSelection: true, newChatContext: true, runtimeConfig: true, sessionModelConfig: true, sessionActions: true,
  slashCommands: true, composerAddMenu: true, threadCommunication: 1, threadAttachments: 1, friendsMessaging: 3, followUpQueue: 1,
  taskStream: 1, taskHistoryRead: 1, reliableTransport: 1, messageChunking: 4,
  elicitationControl: true, asyncQuestionControl: true, questionAttachments: true,
  subagentTranscripts: true, mediaPreview: true, filePreview: true, diagramPreview: true,
  sessionWorkMode: true, newChatWorkMode: true, sessionPinArchive: true, sessionExportContent: true, sessionFork: true, usageDashboard: true,
  profileActivity: true, continueGeneration: true, unreadSync: true, composerPredictions: 1,
  desktopSessions: 1, desktopControlSafety: 1, bots: 1, botTaskSessionNotifications: true,
  botNotificationPolicy: 1, botStandingRules: 1, botFollowupChecks: 1, botAutomationRunNow: 1, botModelConfig: 1,
  draftPolish: 1, goalControl: 1, sessionRecovery: 1, sessionSearch: 1,
};
export const MOBILE_ATTACHMENT_LIMIT = 20 * 1024 * 1024;
export const MOBILE_AUTH_MODES = [...MODEL_SOURCES];
export interface DesktopNativeTransport {
  attach(deliver: (channel: string, value: Json) => Promise<void>): number;
  detach(senderId: number): Promise<void>;
}
export interface MobileEngineOwner { engine: object; generation: number }
export interface MobileCallContext {
  signal: AbortSignal;
  owner: MobileEngineOwner;
  desktopSenderId?: number;
  desktopClientId?: string;
}
export type MobileDispatch = (channel: string, args: Json[], context: MobileCallContext) => Promise<Json>;
export type MobileCall = (channel: string, payload?: Json) => Promise<Json>;
export interface MobileAccount { token: string; userId: string }

const MOBILE_CHANNEL_PREFIX = /^channel '[^']+' failed:\s*/u;
const MOBILE_RPC_PREFIX = /^app-server rpc error -?\d+:\s*/u;
const MOBILE_INTERNAL_STAGE_PREFIX = /^administrator approval requirements failed:\s*/i;
const MOBILE_PROVIDER_CODE_PATTERN = /\b((?:antigravity|gemini|cursor|kiro|trae|workbuddy|kimi|bailian|minimax|zhipu|ark|qoder|qwenwork|claude_cli|codex_cli|local_claude|text_completion)_[a-z0-9_]+|model_context_window_exceeded|proxy_guard_blocked|credential_[a-z0-9_]+)\b/iu;
const MOBILE_AUTH_PROSE_PATTERN = /OAuth token refresh failed|OAuth refresh failed|refresh_token_invalidated|login_expired|Your session has ended|credential (?:is )?(?:missing|invalid|no longer stored)|requires (?:re-?)?login|not (?:logged in|signed in|authenticated)|holds no signed-in account/i;
const MOBILE_NETWORK_PROSE_PATTERN = /timed? ?out|\btimeout\b|connection (?:refused|reset|closed|failed)|network (?:is )?unreachable|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|dns (?:lookup )?(?:failed|error)/i;

export function stripMobileErrorEnvelope(raw: string): string {
  let rest = raw.trim();
  for (let i = 0; i < 4; i++) {
    const next = rest
      .replace(MOBILE_CHANNEL_PREFIX, '')
      .replace(MOBILE_RPC_PREFIX, '')
      .replace(MOBILE_INTERNAL_STAGE_PREFIX, '')
      .trim();
    if (next === rest) break;
    rest = next;
  }
  return rest;
}

export function extractMobileProviderCode(raw: string): string | undefined {
  const inner = stripMobileErrorEnvelope(raw);
  if (!inner) return undefined;
  const match = MOBILE_PROVIDER_CODE_PATTERN.exec(inner);
  if (match?.[1]) return match[1].toLowerCase();
  if (/^model_unavailable$/iu.test(inner)) return 'model_unavailable';
  return undefined;
}

function mobileProviderDisplayName(code: string): string | undefined {
  if (code.startsWith('antigravity_')) return 'Antigravity';
  if (code.startsWith('gemini_')) return 'Gemini API Key';
  if (code.startsWith('cursor_')) return 'Cursor';
  if (code.startsWith('kiro_')) return 'Kiro';
  if (code.startsWith('trae_')) return 'TRAE';
  if (code.startsWith('workbuddy_')) return 'WorkBuddy';
  if (code.startsWith('kimi_')) return 'Kimi';
  if (code.startsWith('bailian_')) return 'Bailian Token Plan';
  if (code.startsWith('minimax_')) return 'MiniMax M Plan';
  if (code.startsWith('zhipu_')) return 'Zhipu Coding Plan';
  if (code.startsWith('ark_')) return 'Volcengine Ark Coding Plan';
  if (code.startsWith('qoder_')) return 'Qoder';
  if (code.startsWith('qwenwork_')) return 'QwenWork';
  if (code.startsWith('claude_cli_') || code.startsWith('local_claude_')) return 'Claude';
  if (code.startsWith('codex_cli_')) return 'Codex';
  return undefined;
}

export function friendlyMobileErrorMessage(raw: string, explicitProviderCode?: string): string {
  const inner = stripMobileErrorEnvelope(raw);
  const code = (explicitProviderCode || extractMobileProviderCode(inner) || '').toLowerCase();
  if (code) {
    if (code === 'antigravity_no_models') {
      return 'No Antigravity models are available for this account. Switch models or check your account login and proxy settings on desktop.';
    }
    if (code === 'antigravity_model_unavailable' || code === 'antigravity_native_model_unavailable') {
      return 'This Antigravity model is unavailable right now. Switch models or check your account login and proxy settings on desktop.';
    }
    if (code === 'antigravity_model_not_offered' || code === 'antigravity_model_unlisted' || code === 'antigravity_model_invalid') {
      return 'This Antigravity model is not available for the signed-in account. Switch models and try again.';
    }
    if (code.endsWith('_model_unavailable') || code === 'model_unavailable' || code === 'kiro_default_model_unavailable' || code === 'kiro_model_not_found') {
      const name = mobileProviderDisplayName(code);
      return name
        ? `This ${name} model is unavailable right now. Switch models or check your account login and proxy settings on desktop.`
        : 'The selected model is unavailable right now. Switch models or check your account login and proxy settings on desktop.';
    }
    if (code === 'model_context_window_exceeded' || code === 'cursor_context_length_exceeded') {
      return 'This conversation exceeds the model context window. Start a new chat or switch models.';
    }
    if (code === 'antigravity_proxy_blocked' || code === 'proxy_guard_blocked') {
      return 'Network proxy protection blocked this request. Check your proxy settings on desktop.';
    }
    if (code === 'antigravity_region_unsupported' || code === 'gemini_region_unsupported' || code === 'trae_local_region_unsupported') {
      return 'This model service is not available in the current region. Check your proxy settings or switch models.';
    }
    if (code === 'gemini_key_rejected') {
      return 'Gemini API Key was rejected. Check or replace your API key on desktop.';
    }
    if (code === 'gemini_base_url_invalid') {
      return 'The custom Gemini API base URL is invalid. Check your settings on desktop.';
    }
    if (code === 'workbuddy_ip_limited') {
      return 'WorkBuddy blocked the current IP address. Check your network or proxy settings on desktop.';
    }
    if (code === 'cursor_content_filter') {
      return 'The model withheld this response due to content policy.';
    }
    if (code.includes('quota_exhausted') || code === 'cursor_usage_limit' || code === 'cursor_token_limit_exceeded') {
      const name = mobileProviderDisplayName(code);
      return name
        ? `${name} quota is exhausted. Switch models or check your account on desktop.`
        : 'Model quota is exhausted. Switch models or check your account on desktop.';
    }
    if (code.includes('rate_limit')) {
      const name = mobileProviderDisplayName(code);
      return name
        ? `${name} rate limit reached. Retry shortly or switch models.`
        : 'Model rate limit reached. Retry shortly or switch models.';
    }
    if (code.includes('model_access_denied') || code === 'antigravity_permission_denied' || code === 'cursor_permission_denied' || code === 'cursor_model_blocked' || code === 'cursor_model_authorization_failed') {
      const name = mobileProviderDisplayName(code);
      return name
        ? `This ${name} account cannot access the selected model. Switch models or check your account on desktop.`
        : 'This account cannot access the selected model. Switch models or check your account on desktop.';
    }
    if (code === 'antigravity_account_disabled' || code === 'antigravity_account_restricted' || code === 'antigravity_verification_required') {
      return 'This Antigravity account needs attention. Check your account on desktop or switch models.';
    }
    if (code === 'cursor_max_mode_required' || code === 'cursor_subscription_required' || code === 'cursor_usage_pricing_required') {
      return 'Your current Cursor plan does not support this request. Check your plan or switch models.';
    }
    if (
      code.includes('login_expired')
      || code.includes('not_signed_in')
      || code.includes('auth_required')
      || code.includes('refresh_unavailable')
      || code.includes('refresh_invalid')
      || code.includes('refresh_failed')
      || code.includes('credential_rejected')
      || code.includes('key_rejected')
      || code.includes('not_a_plan_key')
      || code.includes('not_a_subscription_key')
      || code.includes('api_key_empty')
      || code.includes('needs_reimport')
      || code.includes('credentials_expired')
      || code.includes('credentials_not_found')
      || code.includes('credentials_unavailable')
      || code.includes('credentials_invalid')
      || code.includes('keychain_denied')
      || code.includes('auth_not_found')
      || code.includes('local_not_found')
      || code.includes('local_expired')
      || code.includes('credential_changed')
      || code.includes('account_changed')
    ) {
      const name = mobileProviderDisplayName(code);
      return name
        ? `${name} sign-in or credentials need attention. Check Settings on desktop or switch models.`
        : 'Model source sign-in or credentials need attention. Check Settings on desktop or switch models.';
    }
    if (code.includes('service_unavailable') || code.includes('transport_unavailable') || code.includes('egress_unavailable') || code.includes('timeout')) {
      const name = mobileProviderDisplayName(code);
      return name
        ? `${name} is temporarily unreachable. Check your network or proxy settings and try again.`
        : 'The model service is temporarily unreachable. Check your network or proxy settings and try again.';
    }
    const name = mobileProviderDisplayName(code);
    if (name) return `The ${name} request failed. Retry shortly or switch models.`;
  }
  if (/proxy protection blocked the request/i.test(inner)) {
    return 'Network proxy protection blocked this request. Check your proxy settings on desktop.';
  }
  if (MOBILE_AUTH_PROSE_PATTERN.test(inner)) {
    return 'Your model source login has expired or is not signed in. Check Settings on desktop or switch models.';
  }
  if (MOBILE_NETWORK_PROSE_PATTERN.test(inner)) {
    return 'Could not reach the model service. Check your network or proxy settings and try again.';
  }
  return inner || 'Desktop request failed';
}

export class MobileError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly providerCode?: string,
    readonly rawMessage?: string,
  ) {
    super(message);
    this.name = 'MobileError';
  }
}
export const badRequest = (message: string): MobileError => new MobileError(400, 'bad_request', message);
const CONFLICT_IPC_ERROR_CODES = new Set([
  'PLANNING_UNAVAILABLE',
  'WORK_MODE_UNAVAILABLE',
  'GOAL_UNAVAILABLE',
  'GOAL_CONFLICT',
  'GOAL_INTENT_CONFLICT',
]);
export function mobileHttpStatusForErrorCode(code: string): number {
  if (code === 'export_session_empty') return 422;
  if (CONFLICT_IPC_ERROR_CODES.has(code)) return 409;
  return 500;
}
export function mobileError(error: unknown): MobileError {
  if (error instanceof MobileError) {
    if (error.rawMessage !== undefined) return error;
    const providerCode = error.providerCode ?? extractMobileProviderCode(error.message) ?? extractMobileProviderCode(error.code);
    const cleaned = friendlyMobileErrorMessage(error.message, providerCode);
    if (cleaned !== error.message || providerCode !== error.providerCode) {
      return new MobileError(error.status, error.code, cleaned, providerCode, error.message);
    }
    return error;
  }
  if (error instanceof Error && error.name === 'AbortError') return new MobileError(503, 'bridge_stopped', 'Mobile bridge stopped');
  const value = object(error), nested = object(value.error), kind = string(value.kind);
  if (kind === 'timeout') {
    const method = string(value.method);
    return new MobileError(504, 'engine_timeout', method ? `Desktop engine timed out (${method})` : 'Desktop engine timed out');
  }
  if (kind === 'closed') return new MobileError(503, 'engine_closed', 'Desktop engine connection closed');
  if (kind === 'io') {
    const raw = string(value.message) || 'Desktop engine I/O error';
    const providerCode = extractMobileProviderCode(raw);
    return new MobileError(503, 'engine_io_error', friendlyMobileErrorMessage(raw, providerCode), providerCode, raw);
  }
  if (kind === 'server') {
    const raw = string(value.message) || 'Desktop engine RPC error';
    const providerCode = string(value.providerCode) || string(nested.providerCode) || extractMobileProviderCode(raw);
    return new MobileError(502, 'engine_rpc_error', friendlyMobileErrorMessage(raw, providerCode), providerCode, raw);
  }
  const raw = error instanceof Error ? error.message : string(nested.message) || string(value.message) || 'Desktop request failed';
  const code = string(value.code) || string(nested.code) || 'desktop_error';
  const providerCode = string(value.providerCode) || string(nested.providerCode) || extractMobileProviderCode(raw) || extractMobileProviderCode(code);
  return new MobileError(mobileHttpStatusForErrorCode(code), code, friendlyMobileErrorMessage(raw, providerCode), providerCode, raw);
}
export function sameOwner(a: MobileEngineOwner | undefined, b: MobileEngineOwner | undefined): boolean {
  return !!a && !!b && a.engine === b.engine && a.generation === b.generation;
}
export function nonempty(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value : null; }
export function optionText(value: unknown): string | null {
  return typeof value === 'string' ? [...value.trim().replace(/\s+/gu, ' ')].slice(0, 160).join('') || null : null;
}
export function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw badRequest(field + ' is required');
  return value;
}
export function short(value: unknown): string | null { return typeof value === 'string' ? [...value.trim()].slice(0, 128).join('') || null : null; }
export function workdir(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.includes('\0')) throw badRequest('workdir must be a valid string');
  const path = value.trim();
  if (Buffer.byteLength(path) > 4096) throw new MobileError(413, 'payload_too_large', 'workdir is too long');
  return path || null;
}
export function workspaceId(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const id = required(value, 'workspaceId').trim();
  if (Buffer.byteLength(id) > 128) throw new MobileError(413, 'payload_too_large', 'workspaceId is too long');
  return id;
}
export function title(value: unknown): string {
  const text = required(value, 'title').trim();
  if (Buffer.byteLength(text) > 512) throw new MobileError(413, 'payload_too_large', 'title is too long');
  return truncateByGraphemes(text, 160);
}
export function messageText(value: unknown, hasMedia: boolean): string {
  if (value !== undefined && value !== null && typeof value !== 'string') throw badRequest('text must be a string');
  const text = string(value).trim();
  if ((!text && !hasMedia) || text.includes('\0')) throw badRequest('Message text is required');
  if (Buffer.byteLength(text) > 32 * 1024) throw new MobileError(413, 'payload_too_large', 'Message is too long');
  return text;
}
export function permissionResponse(value: unknown): JsonObject {
  const row = object(value);
  if (!['allow', 'deny'].includes(string(row.decision))) throw badRequest('decision must be allow or deny');
  const result: JsonObject = { decision: row.decision! };
  if (row.updatedInput !== undefined) {
    if (!row.updatedInput || typeof row.updatedInput !== 'object' || Array.isArray(row.updatedInput)) throw badRequest('updatedInput must be an object');
    result.updatedInput = row.updatedInput;
  }
  if (row.acceptedSuggestionIndices !== undefined) {
    if (!Array.isArray(row.acceptedSuggestionIndices) || row.acceptedSuggestionIndices.some(n => typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 50)) throw badRequest('acceptedSuggestionIndices contains an invalid index');
    result.acceptedSuggestionIndices = row.acceptedSuggestionIndices.slice(0, 20);
  }
  return result;
}
export function mainModel(value: unknown): string {
  const text = required(value, 'mainModel').trim();
  if (!validModelSelection(text)) throw badRequest('mainModel is invalid');
  return text;
}

/** Elicitation answers never travel through the approval decision channel. */
export function elicitationResponse(value: unknown): JsonObject {
  const row = object(value), answer = object(row.response);
  if (!['accept', 'answers', 'decline'].includes(string(answer.kind))) throw badRequest('A valid elicitation response is required');
  if (answer.kind === 'accept') {
    const values = answer.values;
    if (values === undefined) return { response: { kind: 'accept' } };
    if (!values || typeof values !== 'object' || (Array.isArray(values) && values.some(item => typeof item !== 'string'))) {
      throw badRequest('values must be a form object or an array of strings');
    }
    return { response: { kind: 'accept', values } };
  }
  if (answer.kind === 'answers') {
    const answers = answer.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.values(answers).some(item => typeof item !== 'string')) {
      throw badRequest('answers must contain string values');
    }
    return { response: { kind: 'answers', answers, ...(answer.attachments === undefined ? {} : { attachments: questionAttachments(answer.attachments, answers) }) } };
  }
  const reason = short(answer.reason);
  return { response: reason ? { kind: 'decline', reason } : { kind: 'decline' } };
}
/** The host validates uploaded paths and the engine owns the request's lifetime. */
function questionAttachments(value: unknown, answers: object): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('attachments must contain question file lists');
  const groups = object(value), entries = Object.entries(groups);
  if (entries.length > 4 || entries.some(([question, files]) => !Object.hasOwn(answers, question) || !Array.isArray(files))) {
    throw badRequest('Attachments must belong to answered questions');
  }
  const files = entries.flatMap(([, files]) => files as Json[]);
  if (files.length > 20) throw new MobileError(413, 'payload_too_large', 'Too many question attachments');
  if (files.some(file => !file || typeof file !== 'object' || Array.isArray(file) || !nonempty(object(file).path))) {
    throw badRequest('Question attachments must be uploaded file descriptors');
  }
  return groups;
}
export function questionAnswer(payload: JsonObject): JsonObject {
  const answer: JsonObject = {};
  for (const key of ['sessionId', 'requestId', 'turnId', 'clientResponseId']) answer[key] = required(payload[key], key);
  const answers = payload.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Object.keys(answers).length
    || Object.values(answers).some(value => typeof value !== 'string')) throw badRequest('answers must contain string values');
  answer.answers = answers;
  if (payload.attachments !== undefined) answer.attachments = questionAttachments(payload.attachments, answers);
  return answer;
}
/** Upload once into the same bounded cache used by desktop question answers. */
export function attachmentUpload(payload: JsonObject): JsonObject {
  const name = required(payload.name, 'name'), type = required(payload.type, 'type');
  if (name.length > 1024 || type.length > 256 || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(type)) throw badRequest('Invalid attachment name or MIME type');
  const buffer = required(payload.buffer, 'buffer'), limit = Math.min(MOBILE_ATTACHMENT_LIMIT, uploadLimit(name, uploadMime(name, type)));
  if (buffer.length > Math.ceil(limit / 3) * 4) throw new MobileError(413, 'payload_too_large', 'Attachment is too large');
  const bytes = decodeBinary(buffer, limit);
  if (!bytes?.length) throw badRequest('Attachment data must be nonempty base64');
  return { name, type, buffer };
}
export function thinking(value: unknown): string {
  if (!['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(string(value))) throw badRequest('thinkingLevel is invalid');
  return string(value);
}
export function authMode(value: unknown): string {
  if (!MOBILE_AUTH_MODES.includes(string(value))) throw badRequest('authMode is invalid');
  return string(value);
}
export function slashName(text: string): string | null { return /^\/([a-zA-Z0-9][a-zA-Z0-9_:-]*)(?:\s|$)/u.exec(text.trimStart())?.[1] ?? null; }
export function pathBase(path: string): string { return path.replace(/[\\/]+$/u, '').split(/[\\/]/u).at(-1) || path; }
export function authorized(headers: IncomingHttpHeaders, url: URL, expected: string): boolean {
  const auth = string(headers.authorization), bearer = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
  const token = bearer || string(headers['x-klaus-mobile-token']) || url.searchParams.get('token') || '';
  const a = Buffer.from(token), b = Buffer.from(expected);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}
export interface IncomingMedia { type: 'image' | 'file'; mimeType: string; filename: string; bytes: Buffer }
export function mediaItems(value: unknown, source = ''): IncomingMedia[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest('media must be an array');
  if (value.length > 8) throw new MobileError(413, 'payload_too_large', 'Too many attachments');
  let total = 0;
  return value.map(raw => {
    const row = object(raw), kind = row.type ?? 'image';
    if (kind !== 'image' && kind !== 'file') throw badRequest('Unsupported attachment type');
    const data = required(row.data, 'Attachment data').trim(), match = (isNativeMediaSource(source) ? /^data:([^,]*);base64,([\s\S]*)$/u : /^data:([^;]*);base64,([\s\S]*)$/u).exec(data);
    const compact = (match?.[2] ?? data).replace(/\s+/gu, '');
    if (compact.length > Math.ceil(10 * 1024 * 1024 / 3) * 4) throw new MobileError(413, 'payload_too_large', 'Attachment is too large');
    // Avoid a repeated-group regexp: multi-megabyte valid input can exhaust V8's regexp stack.
    const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0, bodyLength = compact.length - padding;
    if (compact.length % 4 !== 0 || /[^A-Za-z0-9+/]/u.test(compact.slice(0, bodyLength))) throw badRequest('Attachment data must be base64');
    const bytes = Buffer.from(compact, 'base64');
    if (bytes.toString('base64') !== compact) throw badRequest('Attachment data must be base64');
    if (!bytes.length) throw badRequest('Attachment is empty');
    total += bytes.length;
    if (bytes.length > 10 * 1024 * 1024 || total > 20 * 1024 * 1024) throw new MobileError(413, 'payload_too_large', 'Attachments are too large');
    let mimeType = (string(row.mimeType) || string(row.mime_type) || match?.[1] || '').toLowerCase().trim();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (kind === 'image' && !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) throw new MobileError(400, 'unsupported_media_type', 'Only JPEG, PNG, and WebP images are supported');
    if (kind === 'file' && !(isNativeMediaSource(source) && mediaInputMime('', mimeType)) && !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(mimeType)) mimeType = 'application/octet-stream';
    const extension = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
    let filename = (string(row.filename) || string(row.name)).replace(/[\\/\0]/gu, '').trim() || (kind === 'image' ? 'mobile-image' + extension : 'mobile-file');
    if (kind === 'image' && !/^.+\.[^.]+$/u.test(filename)) filename = [...filename].slice(0, 110).join('') + extension;
    filename = [...filename].slice(0, 120).join('');
    return { type: kind, mimeType, filename, bytes };
  });
}
