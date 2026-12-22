import { VOICE_SELECTABLE_SOURCES } from '../../../shared/voice-input';
import { SIDEBAR_PROMOTE_ON_REPLY_KEY } from '../../../shared/sidebar-preferences';
import { UPDATER_AUTO_DOWNLOAD_KEY } from '../../../shared/updater-preferences';
import { NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY } from '../../../shared/notification-preferences';
import { PRIVACY_MODE_KEY } from '../../../shared/privacy-mode';
import type { Json } from '../../ipc/contract';
import { DEFAULT_WEB_SEARCH_SOURCE, WEB_SEARCH_SOURCES } from '../../../contracts/web-search-settings';

type Values = { kind: 'switch' | 'amount' | 'csv' }
  | { kind: 'choice'; options: readonly string[] } | { kind: 'mapped'; options: Record<string, string> }
  | { kind: 'integer'; min: number; max?: number };
export interface Preference { name: string; row: string; values: Values; unset: string; place: string; about: string }
const switchValue: Values = { kind: 'switch' };
const choice = (...options: string[]): Values => ({ kind: 'choice', options });
const integer = (min: number, max?: number): Values => ({ kind: 'integer', min, max });
const pref = (name: string, row: string, values: Values, unset: string, place: string, about: string): Preference => ({ name, row, values, unset, place, about });
export const PREFERENCES: Preference[] = [
  pref('theme', 'theme', choice('system', 'light', 'dark'), 'system', 'account menu', 'Choose the window appearance.'),
  pref('uiFontSize', 'appearance.ui_font_size', integer(11, 16), '14', 'account menu', 'The interface font size.'),
  pref('codeFontSize', 'appearance.code_font_size', integer(8, 24), '13', 'account menu', 'The font size in code blocks and diffs.'),
  pref('language', 'language', choice('zh', 'en'), 'en', 'account menu', 'The interface language and the engine language hint.'),
  pref('privacyMode', PRIVACY_MODE_KEY, switchValue, 'off', 'account menu, preferences', 'Mask personal identity details (display name, email, phone/account ID, and avatar) across the interface for screen recording and demos without altering stored account credentials.'),
  pref('notifications', 'notification.desktop', switchValue, 'on', 'preferences', 'Notify on completion, failure, input requests and channel disconnection.'),
  pref('notificationSound', 'notification.sound', switchValue, 'on', 'preferences', 'Play a completion sound while the user is away.'),
  pref('friendToast', 'notification.friendToast', switchValue, 'on', 'preferences', 'Show an in-app toast when a friend message arrives while a window is focused.'),
  pref('botTaskSessionNotifications', NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, switchValue, 'off', 'preferences', 'Also notify, play sounds and mark the original chat unread when a Bot reports a dispatched, routed or linked scheduled task.'),
  pref('mutedFriends', 'notification.mutedFriends', { kind: 'csv' }, 'nobody muted', 'preferences', 'Friend ids whose inbound messages never raise a desktop banner; open windows still count them as unread.'),
  pref('followUpMode', 'follow_up_queue_mode', choice('queue', 'steer'), 'queue', 'preferences', 'The default for messages sent during an active turn.'),
  pref('promoteSessionOnReply', SIDEBAR_PROMOTE_ON_REPLY_KEY, switchValue, 'on', 'preferences', 'Move a conversation to the top of its sidebar group when a final reply finishes; when off, completed replies leave its position unchanged.'),
  pref('messagePredictions', 'composer_predictions_enabled', switchValue, 'on', 'preferences', 'Suggest the next message in an empty composer (Tab accepts), following the conversation\'s main model by default to reuse its prompt cache or riding the model chosen in Settings → Preferences → Editor. No suggestions while a turn is running or in plan mode.'),
  pref('voiceInputSource', 'voice.input.source', choice(...VOICE_SELECTABLE_SOURCES), 'system or a signed-in provider source', 'voiceInput', 'Select the dictation provider for both recognition modes in Voice Input settings. Changing transport never substitutes another provider. Account sources reuse their existing sign-in.'),
  pref('voiceLearning', 'voice.learning.enabled', switchValue, 'on', 'voiceInput', 'Learn and apply general writing-style preferences. Disabling personalization keeps dictionary correction learning active.'),
  pref('webSearch', 'klaus.webSearch.enabled', switchValue, 'on', 'engineWeb', 'Offer the search tool. Turning it off does not disable URL fetching.'),
  pref('webSearchSource', 'klaus.webSearch.source', choice(...WEB_SEARCH_SOURCES), DEFAULT_WEB_SEARCH_SOURCE, 'engineWeb', 'Choose the search backend. Builtin searches Bing in a background browser without an API key. Model-native search is also available; subscription search reuses the account configured under model sources. Claude, Codex, Cursor, Qoder, QwenWork, WorkBuddy, Antigravity, Trae, Kimi, Bailian, MiniMax, Zhipu and Ark spend that subscription’s own search service; a subscription without stored credentials stays selectable and asks for its credentials after selection.'),
  pref('webSearchMaxUses', 'klaus.webSearch.maxUses', integer(1), 'the engine default', 'engineWeb', 'Limit searches per turn.'),
  pref('webSearchBlockedDomains', 'klaus.webSearch.blockedDomains', { kind: 'csv' }, 'nothing blocked', 'engineWeb', 'Exclude domains from search results.'),
  pref('webFetchBlockedDomains', 'klaus.webFetch.blockedDomains', { kind: 'csv' }, 'nothing blocked', 'engineWeb', 'Domains that web_fetch refuses to fetch.'),
  pref('webFetchJsRender', 'klaus.webFetch.jsRender', switchValue, 'off', 'engineWeb', 'Stored flag. Built-in page fetch reads the HTTP response and does not execute page JavaScript or install a browser.'),
  pref('maxToolConcurrency', 'klaus.maxToolConcurrency', integer(1), '10', 'no settings page', 'Maximum tool calls running at once.'),
  pref('autoMemory', 'feature:autoMemory', switchValue, 'off', 'engineMemory', 'Extract useful memory after a turn.'),
  pref('budgetUsd', 'klaus.engine.maxBudgetUsd', { kind: 'amount' }, 'no ceiling', 'no settings page', 'The session spending ceiling in US dollars.'),
  pref('checkpoints', 'klaus.checkpointing', switchValue, 'off', 'no settings page', 'Record automatic workspace checkpoints.'),
  pref('threadTools', 'thread_tools.enabled', switchValue, 'on', 'no settings page', 'Let a conversation list, read, create, fork, wait on and message other conversations.'),
  pref('friends', 'friends.enabled', switchValue, 'off', 'friends settings page', 'Let conversations list, message and reply to Klaus friends and run the tasks friends send. Turning it off withdraws the friend tools and the friend context note and declines inbound friend traffic.'),
  pref('autoDownloadUpdates', UPDATER_AUTO_DOWNLOAD_KEY, switchValue, 'on', 'about', 'Download found app updates automatically in the background. When off, checks announce available updates without downloading until requested.'),
];
function onOff(raw: string): boolean | undefined {
  if (['on', '1', 'true', 'yes', 'enable', 'enabled'].includes(raw.toLowerCase())) return true;
  if (['off', '0', 'false', 'no', 'disable', 'disabled'].includes(raw.toLowerCase())) return false;
  return undefined;
}
export function accepts(pref: Preference): string {
  const values = pref.values;
  if (values.kind === 'choice') return values.options.join(' | ');
  if (values.kind === 'mapped') return Object.keys(values.options).join(' | ');
  if (values.kind === 'switch') return 'on | off';
  if (values.kind === 'integer') return `a whole number from ${values.min}${values.max === undefined ? ' upwards' : ' to ' + values.max}, or empty for the default`;
  if (values.kind === 'amount') return 'a positive number of US dollars, or empty for no ceiling';
  return 'a comma-separated list, or empty to clear';
}
export function normalizePreference(pref: Preference, input: Json): string {
  if (input !== null && !['string', 'boolean', 'number'].includes(typeof input)) throw new Error('Preference values must be text, a boolean, a number or null.');
  const raw = input === null ? '' : String(input).trim(), values = pref.values;
  const invalid = () => { throw new Error(`${pref.name} accepts ${accepts(pref)}.`); };
  if (!raw) return ['integer', 'amount', 'csv'].includes(values.kind) ? '' : invalid();
  if (values.kind === 'switch') { const on = onOff(raw); return on === undefined ? invalid() : on ? 'on' : 'off'; }
  if (values.kind === 'choice') return values.options.includes(raw) ? raw : invalid();
  if (values.kind === 'mapped') { const key = Object.keys(values.options).find(key => key.toLowerCase() === raw.toLowerCase()); return key === undefined ? invalid() : values.options[key]!; }
  if (values.kind === 'integer' || values.kind === 'amount') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(raw)) return invalid();
    const number = values.kind === 'integer' ? Math.floor(Number(raw)) : Number(raw);
    if (!Number.isFinite(number)) return invalid();
    if (values.kind === 'integer') return Number.isSafeInteger(number) && number >= values.min && (values.max === undefined || number <= values.max) ? String(number) : invalid();
    return number > 0 ? raw : invalid();
  }
  const items = raw.split(',').map(value => value.trim()).filter(Boolean);
  return items.join(', ');
}
export function preferenceLine(pref: Preference, value: Json): string {
  const stored = Array.isArray(value) ? value.filter(item => typeof item === 'string').join(', ') : value === null ? '' : String(value).trim();
  const current = !stored ? `not set; default: ${pref.unset}` : stored;
  return `${pref.name}: ${current}\nAccepts: ${accepts(pref)}.\n${pref.about}\nLocation: ${pref.place}. Stored as ${pref.row}.`;
}
export function takesEffect(row: string): string {
  if (row.startsWith('klaus.') || row.startsWith('feature:')) return 'Open conversations pick up the updated configuration on their next turn.';
  if (row === 'theme' || row === 'language' || row.startsWith('appearance.')) return 'Open windows re-read this preference immediately.';
  if (row === UPDATER_AUTO_DOWNLOAD_KEY) return 'Takes effect immediately for update checks; turning it on while an update is waiting starts downloading it.';
  // The tool specs are injected at session start, so an already-open conversation
  // keeps the specs it was given; the change reaches the NEXT conversation. This
  // is deliberately not the `klaus.*` "next turn" wording, which would be false
  // for tools that are registered once per conversation, not re-read per turn.
  if (row === 'thread_tools.enabled' || row === 'friends.enabled') return 'New conversations pick this up; already-open ones keep the tools they started with.';
  return 'This applies the next time the feature runs.';
}
