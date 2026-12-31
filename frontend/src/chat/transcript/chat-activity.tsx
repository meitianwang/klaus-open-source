import { useEffect, useRef, useState, type ReactNode } from 'react'
import upperFirst from 'lodash-es/upperFirst'
import { Icon } from '../../components/Icon'
import { intlLocale, useT } from '../../i18n'
import { getSkillsCache } from '../../pages/skills/data'
import { localizeSkillName, normalizeMarketKey } from '../../pages/skills/localize'
import { deviceNameForHost, localDeviceId, useDeviceNamesVersion } from '../device-names'
import styles from './transcript.module.css'
import { mediaGenerationKind, mediaGenerationSummaryState } from './media-generation-activity'
import { genericActivityLabel, semanticActivity, semanticActivityLabel, unwrapIndirectToolCall } from './activity-semantic'

export type ChatActivityKind =
  | 'read' | 'list' | 'list_archived' | 'send' | 'continue' | 'create' | 'fork' | 'wait' | 'list_hosts' | 'list_projects'
  | 'pin' | 'unpin' | 'archive' | 'restore' | 'rename'
export type ChatActivityTool = { toolName: string; args: unknown; state: string; toolCallId?: string; content?: string; output?: { text?: string } | null; media?: Array<{ path: string; mimeType?: string }> }
export type ChatActivityVariant = 'row' | 'summary' | 'summary-text'

/**
 * The six label states of a conversation-coordination tool card.
 *
 * The label for every one of these tools is a six-way select over
 * `{state}`, and the two dimensions are orthogonal: `leading` is whether the card
 * starts a summary line (capitalized) or follows another action (lowercase), and
 * `failed` is whether the call errored. Klaus previously modelled only the leading
 * dimension, so an errored read rendered as "Read chat" — a card that claimed
 * success for a call that failed.
 */
export type ChatActivityState = 'active' | 'completed' | 'following' | 'failed' | 'failed_following' | 'other'

export type NativeActivityKind = 'reading' | 'search' | 'edit' | 'command'

// Native tools and imported native aliases keep their specialized presentation.
// In particular, a host tool containing "list" or "read" is not a file read.
const NATIVE_ACTIVITY_KINDS = new Map<string, NativeActivityKind>([
  ...['read', 'read_file', 'glob', 'ls', 'list_files', 'file_search', 'notebookread', 'notebook_read'].map(name => [name, 'reading'] as const),
  ...['grep', 'tool_search', 'toolsearch', 'web_search', 'websearch', 'web_fetch', 'webfetch'].map(name => [name, 'search'] as const),
  ...['write', 'write_file', 'edit', 'multi_edit', 'multiedit', 'apply_patch', 'notebookedit', 'notebook_edit'].map(name => [name, 'edit'] as const),
  ...['bash', 'bash_output', 'bashoutput', 'exec_command', 'write_stdin', 'kill_shell', 'killshell', 'killbash'].map(name => [name, 'command'] as const),
])
// These native operations have existing detail/media renderers. Browser captures
// can accompany any browser response, not just browser_screenshot, so preserve
// every registered browser operation rather than hiding its image attachments.
const NATIVE_DETAIL_TOOLS = new Set([
  'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_click',
  'browser_type', 'browser_eval', 'browser_console', 'browser_network',
  'browser_read_page', 'browser_find', 'browser_form_input', 'browser_computer',
  'browser_tabs', 'browser_locator', 'browser_page_text', 'browser_batch',
  'browser_resize', 'browser_close', 'browser_gif_creator', 'browser_upload_image',
  'browser_file_upload', 'browser_shortcuts_list', 'browser_shortcuts_execute',
  'browser_switch_browser', 'browser_list_connected_browsers', 'browser_select_browser',
  'browser_history', 'browser_tabs_content', 'browser_content_export', 'browser_download',
  'browser_clipboard', 'browser_dialog', 'browser_mark_tab', 'browser_permission', 'browser_secret_fill',
  // Native and imported aliases with an existing dedicated transcript icon.
  'task_output', 'taskoutput', 'task_stop', 'taskstop', 'taskget', 'tasklist',
  'croncreate', 'cronlist', 'crondelete', 'think', 'advisor', 'pushnotification',
  'monitor', 'remotetrigger', 'enterworktree', 'exitworktree',
])
const STANDALONE_ACTIVITY_TOOLS = new Set([
  'task', 'agent', 'spawn_agent', 'ask_user', 'askuserquestion', 'request_user_input',
  'permission', 'elicitation', 'elicit', 'auth_required', 'createplan', 'enterplanmode', 'exitplanmode',
  'create_plan', 'enter_plan_mode', 'exit_plan_mode', 'suggest_execution_mode', 'update_plan', 'todo_write', 'todowrite',
  'handoff_thread',
])

export type TurnMediaToolSample = {
  toolName: string
  args?: unknown
  isError?: boolean
  outputText?: string
  media?: ReadonlyArray<{ path?: string; sourcePath?: string }>
}

const POST_GENERATION_BOOKKEEPING_TOOLS = new Set([
  'taskwrite', 'taskcreate', 'taskupdate', 'taskget', 'tasklist',
  'todo_write', 'todowrite', 'update_plan',
  'think', 'save_memory', 'get_goal', 'update_goal',
])

const IMAGE_INSPECTION_TOOLS = new Set([
  'read', 'read_file', 'readfile', 'view_image', 'viewimage',
])

function mediaTargetKeys(value: string): string[] {
  const trimmed = value.trim()
  if (!trimmed) return []
  const base = trimmed.split(/[\\/]/).pop() || ''
  return base && base !== trimmed ? [trimmed, base] : [trimmed]
}

function parseToolObjectArgs(args: unknown): Record<string, unknown> | null {
  if (!args) return null
  if (typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* Incomplete or non-JSON arguments carry no structured paths. */ }
  }
  return null
}

function savedPathsFromToolText(text: string | undefined): string[] {
  if (!text || !text.includes('Saved: ')) return []
  const paths: string[] = []
  for (const match of text.matchAll(/Saved: ([^\r\n]*)/g)) {
    const raw = (match[1] || '').trim()
    if (!raw) continue
    if (raw.startsWith('"') || raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw)
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          if (typeof item === 'string' && item.trim()) paths.push(item.trim())
        }
      } catch { /* Malformed JSON paths cannot identify a saved target. */ }
    } else {
      for (const part of raw.split(',')) {
        if (part.trim()) paths.push(part.trim())
      }
    }
  }
  return paths
}

function consumedSourceImageKeys(args: unknown): Set<string> {
  const keys = new Set<string>()
  const obj = parseToolObjectArgs(args)
  if (!obj) return keys
  const list = Array.isArray(obj.source_images)
    ? obj.source_images
    : Array.isArray(obj.sourceImages)
      ? obj.sourceImages
      : []
  for (const entry of list) {
    if (typeof entry === 'string') {
      for (const key of mediaTargetKeys(entry)) keys.add(key)
    }
  }
  for (const field of ['source_image', 'sourceImage']) {
    if (typeof obj[field] === 'string') {
      for (const key of mediaTargetKeys(obj[field] as string)) keys.add(key)
    }
  }
  return keys
}

function isGeneratedMediaInspection(toolName: string, args: unknown, inspectableTargets: ReadonlySet<string>): boolean {
  if (inspectableTargets.size === 0 || !IMAGE_INSPECTION_TOOLS.has(toolName)) return false
  const obj = parseToolObjectArgs(args)
  if (!obj) return false
  for (const field of ['path', 'file_path', 'filePath']) {
    const value = obj[field]
    if (typeof value === 'string' && value.trim()) {
      return mediaTargetKeys(value).some(key => inspectableTargets.has(key))
    }
  }
  return false
}

/**
 * Whether this tool is an explicit visual generation tool (`generate_image` or
 * `generate_video`).
 *
 * `generate_audio` and `generate_music` are deliberately excluded: this predicate
 * feeds the turn's image figure block, while audio tools return saved file paths
 * as text without image media items.
 */
export function isExplicitMediaGenerationTool(toolName: string, args?: unknown): boolean {
  const effective = unwrapIndirectToolCall(toolName, args).toolName
  const kind = mediaGenerationKind(effective || '')
  return kind === 'image' || kind === 'video'
}

/**
 * Collect explicit generation outputs that are terminal deliverables of a turn.
 *
 * A `generate_image` or `generate_video` call at the end of a turn represents the
 * requested deliverable even when the final reply omits its filename. When non-
 * bookkeeping work runs after the generation (such as shell asset conversion, file
 * edits, or further workspace inspection), when a subsequent generation call
 * consumes an earlier output via `source_images`, or when the final reply already
 * embeds Markdown images of its own, unmentioned earlier generations were mid-turn
 * assets or drafts and remain inside the collapsed activity fold.
 */
export function collectTerminalGeneratedMediaPaths(
  tools: Iterable<TurnMediaToolSample>,
  hasInlineFinalImages = false,
): Set<string> {
  if (hasInlineFinalImages) return new Set()
  const candidates: Array<{ path: string; keys: string[] }> = []
  const inspectableTargets = new Set<string>()
  const rebuildInspectable = () => {
    inspectableTargets.clear()
    for (const candidate of candidates) {
      for (const key of candidate.keys) inspectableTargets.add(key)
    }
  }
  for (const raw of tools) {
    const unwrapped = unwrapIndirectToolCall(raw.toolName, raw.args)
    const name = (unwrapped.toolName || '').toLowerCase().replace(/^functions[._]/, '')
    if (isExplicitMediaGenerationTool(unwrapped.toolName)) {
      const consumed = consumedSourceImageKeys(unwrapped.args)
      if (consumed.size > 0 && candidates.length > 0) {
        for (let index = candidates.length - 1; index >= 0; index--) {
          if (candidates[index].keys.some(key => consumed.has(key))) candidates.splice(index, 1)
        }
        rebuildInspectable()
      }
      if (!raw.isError) {
        const savedFallbacks = savedPathsFromToolText(raw.outputText)
        for (const [index, item] of (raw.media || []).entries()) {
          const path = item?.path ? String(item.path) : ''
          if (!path) continue
          const source = item?.sourcePath ? String(item.sourcePath) : savedFallbacks[index] || ''
          const keys = [
            ...mediaTargetKeys(path),
            ...(source ? mediaTargetKeys(source) : []),
          ]
          candidates.push({ path, keys })
          for (const key of keys) inspectableTargets.add(key)
        }
      }
      continue
    }
    if (POST_GENERATION_BOOKKEEPING_TOOLS.has(name) || isGeneratedMediaInspection(name, unwrapped.args, inspectableTargets)) {
      continue
    }
    if (candidates.length > 0) {
      candidates.length = 0
      inspectableTargets.clear()
    }
  }
  return new Set(candidates.map(candidate => candidate.path))
}

export function nativeActivityKind(toolName: string): NativeActivityKind | null {
  return NATIVE_ACTIVITY_KINDS.get(toolName.toLowerCase()) ?? null
}

export function isToolDiscovery(toolName: string): boolean {
  return toolName === 'tool_search' || toolName === 'ToolSearch'
}

export function loadedActivityToolNames(tools: ChatActivityTool[]): Set<string> {
  const names = new Set<string>()
  for (const tool of tools) {
    if (!isToolDiscovery(tool.toolName)) continue
    const text = tool.content ?? tool.output?.text ?? ''
    // The native tool result defines this section separately from tools that
    // were already available and names that could not be found.
    let loading = false
    for (const line of text.split(/\r?\n/)) {
      if (line === 'These tools are now available:') { loading = true; continue }
      if (line === 'These tools were already available:' || line === 'No matching tools found for:') {
        loading = false
        continue
      }
      if (!loading) continue
      const match = /^- ([^\s:]+): /.exec(line)
      if (match) names.add(match[1])
    }
  }
  return names
}

export function mcpActivitySource(toolName: string, args?: unknown): string | null {
  const effective = unwrapIndirectToolCall(toolName, args).toolName
  return /^mcp__(.+?)__.+$/.exec(effective)?.[1]?.trim() || null
}

export function mcpActivityIsCommand(toolName: string, args?: unknown): boolean {
  const source = mcpActivitySource(toolName, args)
  return source === 'node_repl' || source === 'cua_repl'
}

const SOURCE_ACRONYMS = new Set(['GH', 'IA', 'MCP', 'API', 'CI', 'CLI', 'LLM', 'PDF', 'PR', 'UI', 'URL', 'SQL', 'TW', 'GPU', 'CPU'])
const SOURCE_NAMES = new Map([
  ['openai', 'OpenAI'], ['openaideveloperdocs', 'OpenAI Developer Docs'], ['openapi', 'OpenAPI'],
  ['github', 'GitHub'], ['pagerduty', 'PagerDuty'], ['datadog', 'DataDog'],
  ['sharepoint', 'SharePoint'], ['sqlite', 'SQLite'], ['fastapi', 'FastAPI'],
])
const SOURCE_SMALL_WORDS = new Set(['and', 'or', 'to', 'up', 'with'])

export function mcpActivitySourceName(source: string): string {
  return source.replace(/[_-]+/g, ' ').split(/\s+/).filter(Boolean).map((word, index) => {
    const capitalized = word.toUpperCase()
    if (SOURCE_ACRONYMS.has(capitalized)) return capitalized
    if (word.toLowerCase().endsWith('s') && SOURCE_ACRONYMS.has(word.slice(0, -1).toUpperCase())) {
      return `${word.slice(0, -1).toUpperCase()}s`
    }
    const lower = word.toLowerCase()
    return SOURCE_NAMES.get(lower) ?? (index > 0 && SOURCE_SMALL_WORDS.has(lower) ? lower : lower.slice(0, 1).toUpperCase() + lower.slice(1))
  }).join(' ')
}

export function isDynamicActivityTool(toolName: string, args?: unknown): boolean {
  const unwrapped = unwrapIndirectToolCall(toolName, args)
  toolName = unwrapped.toolName
  args = unwrapped.args
  if (mediaGenerationKind(toolName)) return false
  if (semanticActivity(toolName, args)) return false
  if (chatActivityKind(toolName, args)) return true
  // MCP calls retain their existing server-specific renderer and namespace.
  if (toolName.startsWith('mcp__')) return false
  const name = toolName.toLowerCase()
  return !nativeActivityKind(toolName) && !NATIVE_DETAIL_TOOLS.has(name) && !STANDALONE_ACTIVITY_TOOLS.has(name)
}

/** Chat listings retain their query inputs and returned page in a disclosure. */
export function isChatListActivityTool(toolName: string, args?: unknown): boolean {
  const kind = chatActivityKind(toolName, args)
  return kind === 'list' || kind === 'list_archived'
}

/** Compact activity labels also identify rows with specialized disclosures. */
export function isCompactActivityTool(toolName: string, args?: unknown): boolean {
  const unwrapped = unwrapIndirectToolCall(toolName, args)
  return chatActivityKind(unwrapped.toolName, unwrapped.args) !== null
    || ['skill', 'klaus_query', 'read_thread_terminal', 'read_computer_history'].includes(unwrapped.toolName)
}

/**
 * The running-summary call has a single consumer: the desktop pet pill. The
 * transcript keeps its rows out of both the history and the live projection,
 * so the summary text appears only on the surface that asked for it.
 */
export function isPetPillOnlyTool(toolName: string, args?: unknown): boolean {
  const effective = unwrapIndirectToolCall(toolName, args).toolName
  return effective === 'update_running_summary'
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

// Only the host-owned tools have this contract. An unrelated MCP tool with the
// same suffix must retain its own renderer and must never gain navigation.
export function chatActivityKind(toolName: string, args?: unknown): ChatActivityKind | null {
  const unwrapped = unwrapIndirectToolCall(toolName, args)
  toolName = unwrapped.toolName
  args = unwrapped.args
  if (toolName === 'read_thread') return 'read'
  if (toolName === 'list_threads') return 'list'
  if (toolName === 'list_archived_threads') return 'list_archived'
  if (toolName === 'send_message_to_thread') return 'send'
  if (toolName === 'continue_thread') return 'continue'
  if (toolName === 'create_thread') return 'create'
  if (toolName === 'fork_thread') return 'fork'
  if (toolName === 'wait_threads') return 'wait'
  // Listing COMPUTERS is a different object from listing chats, so it gets its own
  // verb rather than sharing the `list` label: "Listed chats" would misreport what
  // the call returned.
  if (toolName === 'list_hosts') return 'list_hosts'
  // Listing PROJECTS is again a different object from listing chats or computers.
  if (toolName === 'list_projects') return 'list_projects'
  // Undoing an action gets its own verb, because "Unpinned chat" is true
  // and "Pinned chat" would be a lie about what the call did.
  if (toolName === 'set_thread_pinned') return record(args)?.pinned === false ? 'unpin' : 'pin'
  if (toolName === 'set_thread_archived') return record(args)?.archived === false ? 'restore' : 'archive'
  if (toolName === 'set_thread_title') return 'rename'
  if (toolName !== 'klaus_query') return null
  const input = record(args)
  if (input?.key !== 'session') return null
  if (input.action === 'history') return 'read'
  if (input.action === 'list') return 'list'
  return null
}

export function chatActivityCompleted(state: string): boolean {
  return state !== 'running' && state !== 'awaiting-approval'
}

/**
 * The conversation id inside a successful `create_thread` result, or null when
 * this result does not carry one.
 *
 * The id exists only in the RESULT — `create_thread` creates the conversation, so
 * its arguments cannot name it — which is why the row reads it here instead of
 * through `chatActivityTarget`. The row has to parse the tool result to learn the
 * id, and swapping the whole row for the created-chat card is deliberately
 * redundant with the model's own `::created-thread` line.
 *
 * THREE shapes parse, because the result text reaches this function through three
 * different routes that do not agree on wrapping:
 * - the host tool envelope `{ success, contentItems: [{ type: 'inputText', text }] }`
 *   (what `thread-tools.ts` `toolText` returns to the engine);
 * - that envelope's `text` unwrapped to the bare result object `{ ok, threadId, … }`
 *   — what a LIVE card holds, because these are dynamic tools and the host splits
 *   `contentItems` before the renderer ever sees them (`splitDynamicToolMedia`);
 * - a JSON STRING holding either of the above, since a result can be quoted once
 *   as text on its way through history.
 *
 * `threadId` is validated only the way the `::created-thread` parser validates it —
 * nonempty and not all whitespace, passed through UNTRIMMED — because a card in
 * the body and a card on the tool row must accept exactly the same ids, and the
 * navigation contract this codebase already uses does not trim. A result that does
 * not parse, or that carries no usable id, yields null and the row keeps its
 * ordinary label — the call may well have succeeded in a way this card cannot link
 * to, and showing no card is the cheaper failure. A result that names a NON-LOCAL
 * host is refused for the same reason `chatActivityTarget` refuses one: this
 * navigator opens local conversations only, and a remote id can collide with a
 * local one. Never throws: this runs during render.
 */
export function createdThreadIdFromToolResult(result: unknown): string | null {
  const seen = new Set<unknown>()
  const idOf = (value: unknown): string | null => {
    if (typeof value !== 'string' || !value.trim()) return null
    return value
  }
  const visit = (value: unknown, depth: number): string | null => {
    if (depth > 5 || value === null || value === undefined) return null
    if (typeof value === 'string') {
      // A result may be a JSON document quoted as a string. A string that does not
      // parse — a plain sentence, an error message — is output, not an id.
      if (!value.trimStart().startsWith('{')) return null
      try { return visit(JSON.parse(value), depth + 1) } catch { return null }
    }
    if (typeof value !== 'object' || seen.has(value)) return null
    seen.add(value)
    if (Array.isArray(value)) {
      // Result content arrives as a block list; the text block is where the tool's
      // own JSON rides.
      for (const item of value) {
        const nested = visit(item, depth + 1)
        if (nested) return nested
      }
      return null
    }
    const record = value as Record<string, unknown>
    const direct = idOf(record.threadId) ?? idOf(record.thread_id)
    // The same host rule `chatActivityTarget` applies to an argument: this
    // navigator opens local conversations only, and a remote id can collide with a
    // local one. Read from THIS record — the one the id came from — so a result
    // naming a remote host cannot fall through to another id further in.
    if (direct) {
      const host = record.hostId ?? record.host_id
      return host !== undefined && host !== 'local' ? null : direct
    }
    for (const key of ['contentItems', 'content', 'result', 'output', 'data', 'text']) {
      const nested = visit(record[key], depth + 1)
      if (nested) return nested
    }
    return null
  }
  return visit(result, 0)
}

/**
 * The created-chat card a tool row should render INSTEAD of its ordinary label,
 * or null when this row is not one.
 *
 * The gate: the row is swapped only for `create_thread`, only once
 * the call COMPLETED, and only when it did not fail. An interrupted call keeps the
 * card for the same reason the activity labels keep their neutral wording — a
 * cancelled turn can still have created the conversation, and the result says so.
 *
 * This is the single place the gate lives, so the component and its tests cannot
 * disagree about which rows swap.
 */
export function createdThreadCardId(tool: { toolName: string; args?: unknown; state: string; output?: string | null }): string | null {
  const effectiveName = unwrapIndirectToolCall(tool.toolName, tool.args).toolName
  if (effectiveName !== 'create_thread') return null
  if (!chatActivityCompleted(tool.state) || chatActivityFailed(tool.state) || tool.state === 'skipped') return null
  return createdThreadIdFromToolResult(tool.output)
}

/**
 * Whether a card reports a FAILED call.
 *
 * `error` is the tool's own failure. `interrupted` is deliberately NOT here: an
 * interrupted turn was cancelled, not failed, and the call may well have landed
 * (a delivered message cannot be un-delivered by the cancellation that followed
 * it), so it keeps the neutral completed wording.
 */
export function chatActivityFailed(state: string): boolean {
  return state === 'error'
}

/**
 * The six label states of a card, derived from the tool's own state plus whether
 * the card leads a summary line. This is the single derivation every caller goes
 * through, so the row card and the summary line cannot disagree.
 */
export function chatActivityState(state: string, leading: boolean): ChatActivityState {
  if (!chatActivityCompleted(state)) return 'active'
  if (chatActivityFailed(state)) return leading ? 'failed' : 'failed_following'
  return leading ? 'completed' : 'following'
}

/**
 * The tools whose card navigates to the conversation it acted on.
 *
 * `read_thread` and `send_message_to_thread` only — both carry a `threadId`
 * argument, which is what makes the target knowable before the call resolves.
 * `create_thread` and `fork_thread` are excluded on purpose: their target is
 * created BY the call, so it exists only in the RESULT and this function — which
 * reads ARGUMENTS — can never know it. Reaching a created conversation is
 * therefore the job of the two result-side paths, neither of which routes through
 * here: `createdThreadIdFromToolResult` (the tool row renders the card itself, a
 * redundant path that survives a model that forgets the directive) and
 * the model's own `::created-thread` line (the body card). An unrelated MCP tool
 * that happens to take a `threadId` must not gain navigation, so this is an
 * allowlist and not a "has threadId" test.
 */
const NAVIGABLE_CHAT_ACTIVITY_KINDS: ReadonlySet<ChatActivityKind> = new Set(['read', 'send', 'continue'])

export function chatActivityTarget(toolName: string, args: unknown, variant: ChatActivityVariant = 'row'): string | null {
  const unwrapped = unwrapIndirectToolCall(toolName, args)
  toolName = unwrapped.toolName
  args = unwrapped.args
  const kind = chatActivityKind(toolName, args)
  if (variant !== 'row' || kind === null || !NAVIGABLE_CHAT_ACTIVITY_KINDS.has(kind)) return null
  const input = record(args)
  const address = toolName === 'klaus_query' ? record(input?.arguments) : input
  // This navigator opens local chats only; remote IDs can collide with local IDs.
  const thisHost = localDeviceId()
  if (address?.hostId !== undefined && address.hostId !== 'local' && (!thisHost || address.hostId !== thisHost)) return null
  const id = toolName === 'klaus_query' ? address?.sessionId : address?.threadId
  // The navigation contract accepts a nonempty string; it does not trim or
  // validate an ID against a possibly stale sidebar inventory.
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * Resolve a kind+state pair to display text.
 *
 * Two lookups, both deliberate:
 * 1. The published key names for the three states that already shipped —
 *    `active`, `completed` and `completed_following` — are kept as-is, so the
 *    existing translations and vectors stay valid and no string had to be
 *    re-translated for this change. That is why `following` maps onto the legacy
 *    `completed_following` key rather than a new one.
 * 2. `t()` returns the KEY ITSELF when a translation is missing, which would put
 *    something like `chat_activity_send_failed` on screen. So a miss falls back to
 *    the `other` form. `other` is reachable ONLY through that fallback:
 *    `chatActivityState` returns one of five states and never `other`, so the
 *    sixth is a defence against a future state arriving without a translation,
 *    not something any card renders today.
 *
 * This is the single place state becomes text; every caller goes through it, so
 * the mapping cannot drift between the row card and the summary line.
 */
function resolveChatActivityLabel(
  translate: (key: string) => string,
  kind: ChatActivityKind,
  state: ChatActivityState,
  leading: boolean,
): string {
  const legacy = state === 'following' ? 'completed_following' : state
  const key = `chat_activity_${kind}_${legacy}`
  const label = translate(key)
  if (label !== key) return label
  const otherKey = `chat_activity_${kind}_other`
  const other = translate(otherKey)
  if (other === otherKey) return label
  return leading ? upperFirst(other) : other
}

/**
 * The market display name for a skill identifier, or '' when it cannot be
 * resolved.
 *
 * The identifier is the skill's directory name, which is what the market list
 * and the installed list key on, so the market cache resolves it to the same
 * localized display name the Skills page shows. The cache is empty until the
 * page or its idle prewarm has run; callers fall back to the raw identifier,
 * because a raw name still tells the user WHICH skill loaded.
 */
export function skillDisplayName(identifier: string): string {
  const fullKey = normalizeMarketKey(identifier)
  if (!fullKey) return ''
  const bareKey = fullKey.includes(':') ? normalizeMarketKey(fullKey.split(':').at(-1)) : fullKey
  const keys = bareKey && bareKey !== fullKey ? [fullKey, bareKey] : [fullKey]
  const cache = getSkillsCache()
  if (cache) {
    for (const list of [cache.installed, cache.market, cache.builtin]) {
      for (const candidate of keys) {
        const match = list.find(item => normalizeMarketKey(item?.dirName || item?.name) === candidate || normalizeMarketKey(item?.upstreamSlug) === candidate)
        const display = match ? localizeSkillName(match) : ''
        if (display) return display
      }
    }
  }
  const table = (window as any).SKILL_TEXT_I18N
  if (table && typeof table === 'object') {
    for (const candidate of keys) {
      if (Object.hasOwn(table, candidate)) {
        const display = localizeSkillName({ dirName: candidate, name: candidate })
        if (display && display !== candidate) return display
      }
    }
  }
  return ''
}

/** The skill directory segment a SKILL.md path points at, e.g. `…/cr-review/SKILL.md` → `cr-review`. */
export function skillIdentifierFromPath(path: string): string {
  return path.replace(/[/\\]SKILL\.md$/i, '').split(/[/\\]/).filter(Boolean).at(-1) ?? ''
}

/**
 * The four-state label for a skill load, shared by the `skill` tool card and
 * by file reads whose target is a SKILL.md, so both surfaces word the same
 * event identically. The identifier is the skill's directory name or the tool
 * call's `name` argument; `{name}` in the message becomes its market display
 * name, falling back to the identifier itself. The caller applies its own
 * leading-capitalization rule.
 */
export function skillActivityLabel(translate: (key: string) => string, identifier: string, state: string): string {
  const key = state === 'error' ? 'failed' : state === 'interrupted' ? 'stopped' : state === 'skipped' ? 'skipped' : state === 'running' || state === 'awaiting-approval' ? 'active' : 'completed'
  const raw = identifier.trim()
  // A streaming call carries no name yet; the unnamed wording stays honest
  // instead of showing a bare tool name or an empty slot.
  if (!raw) return translate(`chat_skill_unnamed_${key}`)
  const name = skillDisplayName(raw) || raw
  return translate(`chat_skill_${key}`).replace('{name}', name)
}

export function dynamicActivityLabel(translate: (key: string) => string, tool: ChatActivityTool, completed: boolean, leading = true): string {
  const unwrapped = unwrapIndirectToolCall(tool.toolName, tool.args)
  if (unwrapped.unwrapped) tool = { ...tool, toolName: unwrapped.toolName, args: unwrapped.args }
  const locale = intlLocale()
  const effectiveState = tool.state === 'done' && !completed ? 'running' : tool.state
  const follow = (label: string) => leading || locale.startsWith('zh') ? label : label.charAt(0).toLowerCase() + label.slice(1)
  const semantic = semanticActivity(tool.toolName, tool.args, typeof tool.content === 'string' ? tool.content : undefined)
  if (semantic) return follow(semanticActivityLabel(semantic, effectiveState, locale))
  const kind = chatActivityKind(tool.toolName, tool.args)
  if (kind) {
    if (tool.state === 'skipped') {
      const base = resolveChatActivityLabel(translate, kind, 'active', false)
      return follow(locale.startsWith('zh') ? `已跳过${base.replace(/^正在/, '')}` : `Skipped ${base}`)
    }
    return resolveChatActivityLabel(translate, kind, chatActivityState(tool.state, leading), leading)
  }
  if (tool.toolName === 'skill') {
    const label = skillActivityLabel(translate, String(record(tool.args)?.name ?? ''), tool.state)
    return leading ? upperFirst(label) : label
  }
  if (tool.toolName === 'klaus_query') {
    const query = klausQueryActivity(tool.args, completed)
    const state = tool.state === 'error' ? 'failed' : tool.state === 'interrupted' ? 'stopped' : tool.state === 'skipped' ? 'skipped' : completed ? 'completed' : 'active'
    const label = translate(`chat_query_${state === 'active' || state === 'completed' ? query.verb + '_' : ''}${state}`)
      .replace('{target}', translate(`chat_query_target_${query.target}`))
    return leading ? upperFirst(label) : label
  }
  if (tool.toolName === 'read_thread_terminal') {
    if (tool.state === 'skipped') return follow(locale.startsWith('zh') ? '已跳过读取终端输出' : 'Skipped reading terminal output')
    const state = !completed ? 'active' : leading ? 'completed' : 'completed_following'
    return translate(`chat_activity_terminal_${state}`)
  }
  if (tool.toolName === 'read_computer_history') {
    if (tool.state === 'skipped') return follow(locale.startsWith('zh') ? '已跳过读取电脑使用记录' : 'Skipped reading computer history')
    const state = !completed ? 'active' : leading ? 'completed' : 'completed_following'
    return translate(`chat_activity_computer_history_${state}`)
  }
  return follow(genericActivityLabel(tool.toolName, effectiveState, locale))
}

function klausQueryActivity(args: unknown, completed = false): { key: string; target: string; verb: 'query' | 'read' | 'search' | 'view' } {
  const input = record(args)
  const scope = typeof input?.key === 'string' ? input.key : ''
  // Only the top-level action is executed by the host. An action nested in
  // arguments is not a request to search/read and must not be presented as one.
  const action = typeof input?.action === 'string' ? input.action : ''
  const key = `${scope}:${action}`
  if (scope === 'docs') {
    if (!action && completed) return { key, target: 'docs_actions', verb: 'view' }
    if (action === 'search') return { key, target: 'docs', verb: 'search' }
    if (action === 'section') return { key, target: 'section', verb: 'read' }
    if (action === 'outline') return { key, target: 'outline', verb: 'view' }
    return { key, target: 'docs', verb: 'query' }
  }
  if (scope === 'account') {
    if (!action && completed) return { key, target: 'account_actions', verb: 'view' }
    return { key, target: action === 'status' ? 'account_status' : 'account', verb: 'query' }
  }
  return { key, target: 'klaus', verb: 'query' }
}

export function navigateChatActivity(toolName: string, args: unknown, navigate: (id: string) => unknown): boolean {
  const target = chatActivityTarget(toolName, args)
  if (target === null) return false
  void navigate(target)
  return true
}

function ActivityLabel({ active, children }: { active: boolean; children: ReactNode }) {
  const element = useRef<HTMLSpanElement>(null)
  const canAnimate = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  useEffect(() => {
    if (!active || !canAnimate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const node = element.current
    if (!node) return
    let finish: ReturnType<typeof setTimeout> | undefined
    let interval: ReturnType<typeof setInterval> | undefined
    const sweep = () => {
      if (finish) clearTimeout(finish)
      node.classList.remove(styles['chat-activity-sweeping'])
      node.classList.add(styles['chat-activity-sweeping'])
      finish = setTimeout(() => {
        node.classList.remove(styles['chat-activity-sweeping'])
        finish = undefined
      }, 1000)
    }
    const start = setTimeout(() => {
      sweep()
      interval = setInterval(sweep, 4000)
    }, 600)
    return () => {
      clearTimeout(start)
      if (finish) clearTimeout(finish)
      if (interval) clearInterval(interval)
      node.classList.remove(styles['chat-activity-sweeping'])
    }
  }, [active, canAnimate])
  return <span ref={element} className={`${styles['chat-activity-label']}${active ? ` ${styles['chat-activity-active']}` : ''}`}>
    {children}
    {active && canAnimate ? <span aria-hidden="true" className={styles['chat-activity-sweep']}>
      <span className={styles['chat-activity-highlight']}>{children}</span>
    </span> : null}
  </span>
}

/**
 * The display title of the conversation a coordination tool acted on, or '' when
 * it cannot be resolved on this screen.
 *
 * The row reads "Sent message to {title}" — the destination is part of the
 * event, not a detail hidden in the collapsed JSON. The sidebar inventory is the
 * same source the row's own navigation uses, resolved through the host-published
 * lookup so this module stays decoupled from the sidebar store. A remote-host
 * target or a thread this device has never listed resolves to '' and the label
 * keeps its generic wording, which is honest: showing no name beats guessing.
 */
export function chatActivityTargetTitle(toolName: string, args: unknown): string {
  const target = chatActivityTarget(toolName, args, 'row')
  if (!target) return ''
  const known = (typeof window !== 'undefined' ? (window as any).getKnownSessionInfo?.(target) : null) || null
  const title = String(known?.title || '').trim()
  if (!title || /^(?:新对话|New Chat)$/i.test(title)) return ''
  return title
}

/**
 * The opening of the message a `send_message_to_thread` carried, for the row.
 *
 * "Sent message to chat" leaves the user to expand JSON to learn what went out;
 * the delegated row names the destination, and the approval card already
 * shows the message head for the same reason. Here the head is appended after
 * the title so one row answers "to whom, saying what" without expanding.
 */
export function delegationAttachmentTag(value: unknown): string {
  const names = Array.isArray(value) ? value.flatMap(path => typeof path === 'string' && path.trim() ? [path.trim().split(/[/\\]/).filter(Boolean).at(-1) || path.trim()] : []) : []
  return names.length ? `[${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}]` : ''
}

export function chatActivitySentHead(args: unknown, limit = 80): string {
  const record = args as Record<string, unknown> | null
  const prompt = record?.prompt
  const head = typeof prompt === 'string' ? prompt.trim().replace(/\s+/g, ' ') : ''
  return [head.length > limit && head ? `${head.slice(0, limit)}…` : head, delegationAttachmentTag(record?.attachments)].filter(Boolean).join(' ')
}

export function chatActivityContinueDetail(args: unknown, limit = 80): string {
  const record = args as Record<string, unknown> | null
  const model = typeof record?.model === 'string' ? record.model.trim() : ''
  const rawNote = typeof record?.note === 'string' ? record.note.trim().replace(/\s+/g, ' ') : ''
  const note = rawNote.length > limit ? `${rawNote.slice(0, limit)}…` : rawNote
  return [model, note].filter(Boolean).join(' · ')
}

export function ChatActivity({ tool, variant = 'row', leading = true, navigate }: {
  tool: ChatActivityTool
  variant?: ChatActivityVariant
  leading?: boolean
  navigate?: (id: string) => unknown
}) {
  const t = useT()
  // Device names arrive asynchronously from the account device list; a row that
  // names the destination computer must repaint when the name resolves.
  useDeviceNamesVersion()
  const unwrapped = unwrapIndirectToolCall(tool.toolName, tool.args)
  if (unwrapped.unwrapped) tool = { ...tool, toolName: unwrapped.toolName, args: unwrapped.args }
  const kind = chatActivityKind(tool.toolName, tool.args)
  if (!isDynamicActivityTool(tool.toolName, tool.args)) return null
  const completed = chatActivityCompleted(tool.state)
  const target = chatActivityTarget(tool.toolName, tool.args, variant)
  const // Only settled send/continue rows name the destination. Other chat actions and
    // summary lines use their localized lifecycle wording.
    targetTitle = variant === 'row' && (kind === 'send' || kind === 'continue') && completed && !chatActivityFailed(tool.state) && tool.state !== 'skipped' ? chatActivityTargetTitle(tool.toolName, tool.args) : ''
  const // The message opening (or model/note detail for continue_thread) rides on
    // EVERY settled row, local or remote, including a failed one.
    sentHead = variant === 'row' && completed
      ? (tool.toolName === 'send_message_to_thread'
        ? chatActivitySentHead(tool.args)
        : tool.toolName === 'continue_thread'
          ? chatActivityContinueDetail(tool.args)
          : '')
      : ''
  const // A cross-computer send/continue names the destination COMPUTER, not a chat title:
    // the target conversation lives on another device and this device has no
    // title for it. Unresolved falls through to the generic wording — but still
    // carries the detail head, which is the half that must never drop.
    remoteDevice = variant === 'row' && (tool.toolName === 'send_message_to_thread' || tool.toolName === 'continue_thread')
      ? deviceNameForHost((tool.args as Record<string, unknown> | null)?.hostId as string | undefined)
      : ''
  const state = chatActivityState(tool.state, leading)
  const stateKey = state === 'following' ? 'completed_following' : state
  const label = <ActivityLabel active={!completed}>
    {remoteDevice && (kind === 'send' || kind === 'continue')
      ? t(`chat_activity_${kind}_remote_${stateKey}`).replace('{device}', remoteDevice) + (sentHead ? ` — ${sentHead}` : '')
      : targetTitle
        ? t(`chat_activity_${kind}_to_${stateKey}`).replace('{title}', targetTitle) + (sentHead ? ` — ${sentHead}` : '')
        : dynamicActivityLabel(t, tool, completed, leading) + (sentHead ? ` — ${sentHead}` : '')}
  </ActivityLabel>
  const content = <>{variant === 'summary-text' ? null : <Icon name="chat-activity" size={16} />}{label}</>
  const className = `${styles['chat-activity']}${variant === 'row' ? '' : ` ${styles['chat-activity-summary']}`}`
  const prompt = (tool.args as Record<string, unknown> | null)?.prompt
  if (variant === 'row' && kind === 'send' && typeof prompt === 'string' && prompt.length > 0) {
    return <details className={styles['chat-send-disclosure']} data-chat-send-disclosure>
      <summary className={className} data-chat-activity="send" data-chat-send-summary>
        {content}<Icon name="chevron-right" size={14} />
      </summary>
      <div className={styles['chat-send-body']}>
        <div className={styles['chat-send-heading']}>{t('chat_activity_sent_message_body')}</div>
        <pre className={styles['chat-send-message']}>{prompt}</pre>
        {target ? <button type="button" className={styles['chat-send-open']} data-chat-activity-thread-id={target}
          onClick={event => {
            event.stopPropagation()
            navigateChatActivity(tool.toolName, tool.args, navigate ?? (id => (window as any).klausSwitchSession?.(id)))
          }}>{t('chat_activity_created_thread_open')}</button> : null}
      </div>
    </details>
  }
  if (!kind && variant === 'row') return <div className={className} data-chat-activity="dynamic">{content}</div>
  if (target === null) return <span className={className} data-chat-activity={kind ?? 'dynamic'}>{content}</span>
  return <button type="button" className={`${className} ${styles['chat-activity-link']}`}
    data-chat-activity={kind} data-chat-activity-thread-id={target}
    onClick={event => {
      event.stopPropagation()
      navigateChatActivity(tool.toolName, tool.args, navigate ?? (id => (window as any).klausSwitchSession?.(id)))
    }}>{content}</button>
}

export function chatActivitySummaryParts(tools: ChatActivityTool[]): ChatActivityTool[] {
  const seen = new Map<string, ChatActivityTool>()
  for (const rawTool of tools) {
    const unwrapped = unwrapIndirectToolCall(rawTool.toolName, rawTool.args)
    const tool = unwrapped.unwrapped ? { ...rawTool, toolName: unwrapped.toolName, args: unwrapped.args } : rawTool
    if (!isDynamicActivityTool(tool.toolName, tool.args)) continue
    const kind = chatActivityKind(tool.toolName, tool.args)
    const key = `host:${tool.toolName}:${tool.toolName === 'klaus_query' ? kind ?? klausQueryActivity(tool.args).key : ''}`
    const previous = seen.get(key)
    seen.set(key, previous ? { ...previous, state: mediaGenerationSummaryState([previous.state, tool.state]) } : tool)
  }
  return [...seen.values()]
}

export function formatActivitySummaryList(parts: string[], locale = intlLocale()): string {
  if (parts.length <= 1) return parts[0] ?? ''
  if (locale.startsWith('zh')) return parts.join('，')
  return new Intl.ListFormat(locale, { style: 'long', type: 'unit' }).format(parts)
}

export function chatActivitySummaryLabel(translate: (key: string) => string, tools: ChatActivityTool[], leading = true): string {
  return formatActivitySummaryList(
    chatActivitySummaryParts(tools).map((tool, index) => dynamicActivityLabel(
      translate, tool, true, leading && index === 0,
    )),
  )
}


export function ChatActivityDisclosure({ label, active, thinking = false, icon, summaryKey, open, onToggle, children }: {
  label: string
  active: boolean
  thinking?: boolean
  icon?: ReactNode
  summaryKey?: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const [bodyMounted, setBodyMounted] = useState(open)
  useEffect(() => { if (open) setBodyMounted(true) }, [open])
  const key = summaryKey ?? (active ? thinking ? 'thinking' : label : 'summary')
  const latest = { key, label, active, thinking, icon }
  const [displayed, setDisplayed] = useState(latest)
  const lastCommit = useRef<number | null>(null)
  useEffect(() => {
    const now = Date.now()
    lastCommit.current ??= now
    if (key === displayed.key) return
    const commit = () => {
      lastCommit.current = Date.now()
      setDisplayed(latest)
    }
    if (!active) { commit(); return }
    const remaining = 1000 - (now - lastCommit.current)
    if (remaining <= 0) { commit(); return }
    const timer = setTimeout(commit, remaining)
    return () => clearTimeout(timer)
  }, [key, label, active, thinking, icon, displayed.key])
  const header = !active || displayed.key === key ? latest : displayed
  return <div className={`${styles['chat-activity-fold']}${open ? ' open' : ''}`}>
    <button type="button" className={styles['chat-activity-toggle']} aria-expanded={open}
      onClick={event => { event.stopPropagation(); onToggle() }}>
      {header.thinking ? null : header.icon ?? <Icon name="chat-activity" size={16} />}
      <ActivityLabel active={header.active}>{header.label}</ActivityLabel>
      <Icon name="chevron-right" cls={styles['activity-fold-chevron']} />
    </button>
    <div className={styles['chat-activity-collapse']} inert={!open} aria-hidden={!open}
      onTransitionEnd={event => {
        if (event.target === event.currentTarget && !open) setBodyMounted(false)
      }}>
      <div className={styles['chat-activity-body']}>{open || bodyMounted ? children : null}</div>
    </div>
  </div>
}
