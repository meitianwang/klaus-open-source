import { execFile } from 'node:child_process';

export interface LocalSpeechVoiceOption {
  name: string;
  locale: string;
}

export interface ListLocalSpeechVoicesResult {
  supported: boolean;
  voices: LocalSpeechVoiceOption[];
}

export type ExecSayVoiceListFn = (
  file: string,
  args: readonly string[],
) => Promise<string>;

export interface ListLocalSpeechVoicesOptions {
  platform?: NodeJS.Platform;
  execSay?: ExecSayVoiceListFn;
  bypassCache?: boolean;
}

const SAFE_COMPANION_VOICE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ()（）._-]{0,127}$/u;
const SAY_BINARY = '/usr/bin/say';
const SAY_LIST_TIMEOUT_MS = 5000;
const SAY_LIST_MAX_BUFFER_BYTES = 1024 * 1024;

const NOVELTY_EN_VOICES = new Set([
  'Albert',
  'Bad News',
  'Bahh',
  'Bells',
  'Boing',
  'Bubbles',
  'Cellos',
  'Good News',
  'Jester',
  'Junior',
  'Organ',
  'Ralph',
  'Superstar',
  'Trinoids',
  'Whisper',
  'Wobble',
  'Zarvox',
]);

/**
 * Validate and normalize a local speech synthesis voice name.
 * Returns `""` for system default (`""` or `"default"`) and for any malformed
 * or unsafe input (leading `-` flags, control characters, path separators,
 * shell metacharacters, or overlong values).
 */
export function sanitizeCompanionVoiceName(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (/[\u0000-\u001f\u007f]/.test(value)) return '';
  const trimmed = value.trim().replace(/ +/g, ' ');
  if (!trimmed || trimmed.toLowerCase() === 'default') return '';
  if (trimmed.includes('..') || trimmed.includes('--')) return '';
  return SAFE_COMPANION_VOICE_NAME_RE.test(trimmed) ? trimmed : '';
}

/**
 * Strict validator for user/agent preference patches: accepts `""` or `"default"`
 * to reset back to system default, or a non-empty string accepted by
 * `sanitizeCompanionVoiceName`. Rejects whitespace-only non-empty strings and
 * unsafe/malformed values.
 */
export function isValidCompanionVoiceNamePatch(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === 'default') return true;
  return sanitizeCompanionVoiceName(value) !== '';
}

function localeRank(locale: string): number {
  const normalized = locale.toLowerCase();
  if (normalized === 'zh_cn') return 0;
  if (normalized === 'zh_hk') return 1;
  if (normalized === 'zh_tw') return 2;
  if (normalized.startsWith('zh_')) return 3;
  if (normalized === 'en_us') return 4;
  if (normalized === 'en_gb') return 5;
  if (normalized.startsWith('en_')) return 6;
  return 7;
}

export function parseSayVoiceListOutput(stdout: string): {
  voices: LocalSpeechVoiceOption[];
  allVoiceNames: Set<string>;
} {
  const allVoiceNames = new Set<string>();
  const seenZhEn = new Set<string>();
  const voices: LocalSpeechVoiceOption[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(.+?)\s+([a-z]{2,3}[-_][A-Za-z0-9]+)(?:\s+#\s*(.*))?$/);
    if (!match) continue;
    const safeName = sanitizeCompanionVoiceName(match[1]);
    if (!safeName) continue;
    const normalizedLocale = match[2]!.trim().replace(/-/g, '_');
    allVoiceNames.add(safeName);
    if (!/^(?:zh|en)_/i.test(normalizedLocale)) continue;
    if (seenZhEn.has(safeName)) continue;
    seenZhEn.add(safeName);
    voices.push({ name: safeName, locale: normalizedLocale });
  }

  voices.sort((a, b) => {
    const rankDiff = localeRank(a.locale) - localeRank(b.locale);
    if (rankDiff !== 0) return rankDiff;
    const noveltyDiff = Number(NOVELTY_EN_VOICES.has(a.name)) - Number(NOVELTY_EN_VOICES.has(b.name));
    if (noveltyDiff !== 0) return noveltyDiff;
    return a.name.localeCompare(b.name, 'en');
  });

  return { voices, allVoiceNames };
}

function defaultExecSay(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: SAY_LIST_TIMEOUT_MS, maxBuffer: SAY_LIST_MAX_BUFFER_BYTES, encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
      },
    );
  });
}

let cachedDefaultResult: ListLocalSpeechVoicesResult | undefined;
let cachedAllInstalledVoiceNames: Set<string> | undefined;
let inflightDefaultEnumeration: Promise<ListLocalSpeechVoicesResult> | undefined;

/**
 * Returns `true` only after local voices have been successfully enumerated on
 * macOS and `voiceName` is confirmed absent from the installed voice inventory.
 */
export function isKnownUnavailableLocalVoice(voiceName: string): boolean {
  const safe = sanitizeCompanionVoiceName(voiceName);
  if (!safe) return false;
  if (!cachedAllInstalledVoiceNames || cachedAllInstalledVoiceNames.size === 0) return false;
  return !cachedAllInstalledVoiceNames.has(safe);
}

export function resetLocalSpeechVoicesCacheForTests(): void {
  cachedDefaultResult = undefined;
  cachedAllInstalledVoiceNames = undefined;
  inflightDefaultEnumeration = undefined;
}

export async function listLocalSpeechVoices(
  options?: ListLocalSpeechVoicesOptions,
): Promise<ListLocalSpeechVoicesResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { supported: false, voices: [] };
  }

  const useDefaultCache = !options?.execSay && !options?.platform && !options?.bypassCache;
  if (useDefaultCache && cachedDefaultResult) {
    return {
      supported: cachedDefaultResult.supported,
      voices: cachedDefaultResult.voices.map(v => ({ ...v })),
    };
  }
  if (useDefaultCache && inflightDefaultEnumeration) {
    const shared = await inflightDefaultEnumeration;
    return {
      supported: shared.supported,
      voices: shared.voices.map(v => ({ ...v })),
    };
  }

  const runner = options?.execSay ?? defaultExecSay;
  const task = (async (): Promise<ListLocalSpeechVoicesResult> => {
    try {
      const stdout = await runner(SAY_BINARY, ['-v', '?']);
      const parsed = parseSayVoiceListOutput(stdout);
      const result: ListLocalSpeechVoicesResult = {
        supported: true,
        voices: parsed.voices,
      };
      if (useDefaultCache) {
        cachedDefaultResult = result;
        if (parsed.allVoiceNames.size > 0) {
          cachedAllInstalledVoiceNames = parsed.allVoiceNames;
        }
      }
      return {
        supported: result.supported,
        voices: result.voices.map(v => ({ ...v })),
      };
    } catch {
      return { supported: false, voices: [] };
    } finally {
      if (useDefaultCache) {
        inflightDefaultEnumeration = undefined;
      }
    }
  })();

  if (useDefaultCache) {
    inflightDefaultEnumeration = task;
  }
  return await task;
}
