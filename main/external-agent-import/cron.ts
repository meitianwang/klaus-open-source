import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as TOML from '@iarna/toml';
import { nextScheduledSlot } from '../services/cron-runtime';
import { checkCancelled } from '../services/download';
import { validThinkingLevel } from '../services/session-store';
import { object, string, type JsonObject } from '../services/service-types';
import { pathInside } from '../services/workspaces';
import {
  discoverCodexSavedProjects,
  loadCodexStoreSnapshot,
  normalizeCodexProjectRoot,
  type CodexStoreSnapshot,
} from './codex-store';
import { directory, names, present, sourceBytes, sourceJson, unique, withinSource } from './files';
import type { ExternalProvider } from './providers';

export { discoverCodexSavedProjects };

export interface DiscoveredCronTask {
  id: string;
  sourceId: string;
  name: string;
  schedule: string;
  timezone?: string;
  prompt: string;
  enabled: boolean;
  deleteAfterRun: boolean;
  workdir?: string;
  thinking?: string;
  notificationPolicy: 'all_runs' | 'failed_runs_only';
  createdBy: string;
  createdAt?: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6,
};

function clippedLine(text: string, max = 48): string {
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? 'Scheduled task';
  const chars = [...firstLine];
  return chars.length <= max ? firstLine : chars.slice(0, max - 3).join('') + '...';
}

function validTimeZone(zone: string | undefined): string | undefined {
  const trimmed = zone?.trim();
  if (!trimmed) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: trimmed }).format();
    return trimmed;
  } catch {
    return undefined;
  }
}

function parseIntList(raw: string | undefined, min: number, max: number): number[] | null {
  if (!raw) return [];
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < min || num > max) return null;
    if (!out.includes(num)) out.push(num);
  }
  return out.length ? out.sort((a, b) => a - b) : null;
}

function parseDtstartParts(raw: string): { hour?: number; minute?: number; day?: number } {
  const match = /(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?/.exec(raw);
  if (!match) return {};
  const day = Number(match[3]), hour = Number(match[4]), minute = Number(match[5]);
  return {
    ...(day >= 1 && day <= 31 ? { day } : {}),
    ...(hour >= 0 && hour <= 23 ? { hour } : {}),
    ...(minute >= 0 && minute <= 59 ? { minute } : {}),
  };
}

/** Converts an iCalendar RRULE string into a 5-part cron expression and optional timezone. */
export function convertRruleToCron(
  rawRrule: string | undefined,
  now = Date.now(),
): { schedule: string; timezone?: string; deleteAfterRun: boolean } | { unsupportedReason: string } {
  const trimmed = (rawRrule ?? '').trim() || 'FREQ=HOURLY;INTERVAL=24;BYMINUTE=0';
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let rruleBody = '';
  let timezone: string | undefined;
  let dtstartParts: { hour?: number; minute?: number; day?: number } = {};

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper.startsWith('EXRULE') || upper.startsWith('EXDATE') || upper.startsWith('RDATE')) {
      return { unsupportedReason: 'exclusion rules are not supported by 5-field cron' };
    }
    if (upper.startsWith('DTSTART')) {
      const tzMatch = /;TZID=([^:;]+):/i.exec(line);
      if (tzMatch) {
        const validated = validTimeZone(tzMatch[1]);
        if (!validated) return { unsupportedReason: `invalid timezone ${tzMatch[1]}` };
        timezone = validated;
      } else if (upper.endsWith('Z')) {
        timezone ??= 'UTC';
      }
      const colon = line.indexOf(':');
      if (colon >= 0) dtstartParts = parseDtstartParts(line.slice(colon + 1));
      continue;
    }
    if (upper.startsWith('TZID=')) {
      const validated = validTimeZone(line.slice('TZID='.length));
      if (!validated) return { unsupportedReason: `invalid timezone ${line.slice('TZID='.length)}` };
      timezone = validated;
      continue;
    }
    if (upper.startsWith('RRULE:')) {
      if (rruleBody) return { unsupportedReason: 'multiple RRULE lines are not supported' };
      rruleBody = line.slice('RRULE:'.length).trim();
      continue;
    }
    if (upper.includes('FREQ=')) {
      if (rruleBody) return { unsupportedReason: 'multiple RRULE definitions are not supported' };
      rruleBody = line;
    }
  }

  if (!rruleBody) rruleBody = 'FREQ=HOURLY;INTERVAL=24;BYMINUTE=0';
  const pairs = new Map<string, string>();
  for (const token of rruleBody.split(';')) {
    const piece = token.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    if (eq <= 0) return { unsupportedReason: `malformed RRULE segment ${piece}` };
    const key = piece.slice(0, eq).trim().toUpperCase();
    const val = piece.slice(eq + 1).trim();
    if (key === 'TZID') {
      const validated = validTimeZone(val);
      if (!validated) return { unsupportedReason: `invalid timezone ${val}` };
      timezone = validated;
      continue;
    }
    pairs.set(key, val);
  }

  for (const unsupported of ['BYSETPOS', 'BYYEARDAY', 'BYWEEKNO', 'UNTIL']) {
    if (pairs.has(unsupported)) return { unsupportedReason: `RRULE ${unsupported} cannot be represented as standard cron` };
  }

  let deleteAfterRun = false;
  if (pairs.has('COUNT')) {
    const count = Number(pairs.get('COUNT'));
    if (count === 1) deleteAfterRun = true;
    else return { unsupportedReason: `RRULE COUNT=${pairs.get('COUNT')} cannot be represented as standard cron` };
  }

  const freq = (pairs.get('FREQ') ?? '').toUpperCase();
  const intervalRaw = pairs.get('INTERVAL');
  const interval = intervalRaw === undefined ? 1 : (/^\d+$/.test(intervalRaw) ? Number(intervalRaw) : NaN);
  if (!Number.isSafeInteger(interval) || interval <= 0) return { unsupportedReason: 'invalid RRULE INTERVAL' };

  const minutes = pairs.has('BYMINUTE') ? parseIntList(pairs.get('BYMINUTE'), 0, 59) : [dtstartParts.minute ?? 0];
  if (!minutes) return { unsupportedReason: 'invalid BYMINUTE' };
  const hours = pairs.has('BYHOUR') ? parseIntList(pairs.get('BYHOUR'), 0, 23) : null;
  if (pairs.has('BYHOUR') && !hours) return { unsupportedReason: 'invalid BYHOUR' };

  let schedule = '';
  if (freq === 'MINUTELY') {
    if (pairs.has('BYHOUR') || pairs.has('BYDAY') || pairs.has('BYMONTHDAY') || pairs.has('BYMONTH')) {
      return { unsupportedReason: 'MINUTELY with calendar filters is not supported' };
    }
    if (interval > 59) return { unsupportedReason: `MINUTELY INTERVAL=${interval} exceeds 59` };
    schedule = interval === 1 ? '* * * * *' : `*/${interval} * * * *`;
  } else if (freq === 'HOURLY') {
    const minExpr = minutes.join(',');
    if (pairs.has('BYMONTHDAY') || pairs.has('BYMONTH')) {
      return { unsupportedReason: 'HOURLY with month filters is not supported' };
    }
    let dowExpr = '*';
    if (pairs.has('BYDAY')) {
      const days = parseWeekdays(pairs.get('BYDAY')!);
      if (!days) return { unsupportedReason: 'invalid BYDAY' };
      dowExpr = days.join(',');
    }
    if (interval === 1) {
      const hourExpr = hours ? hours.join(',') : '*';
      schedule = `${minExpr} ${hourExpr} * * ${dowExpr}`;
    } else if (interval === 24) {
      const hourExpr = hours ? hours.join(',') : String(dtstartParts.hour ?? 0);
      schedule = `${minExpr} ${hourExpr} * * ${dowExpr}`;
    } else if (interval >= 2 && interval <= 23 && !hours) {
      schedule = `${minExpr} */${interval} * * ${dowExpr}`;
    } else {
      return { unsupportedReason: `HOURLY INTERVAL=${interval} cannot be represented losslessly` };
    }
  } else if (freq === 'DAILY') {
    if (pairs.has('BYDAY') || pairs.has('BYMONTHDAY') || pairs.has('BYMONTH')) {
      return { unsupportedReason: 'DAILY with calendar day filters is ambiguous' };
    }
    const minExpr = minutes.join(',');
    const hourExpr = hours ? hours.join(',') : String(dtstartParts.hour ?? 9);
    if (interval === 1) schedule = `${minExpr} ${hourExpr} * * *`;
    else if (interval >= 2 && interval <= 31) schedule = `${minExpr} ${hourExpr} */${interval} * *`;
    else return { unsupportedReason: `DAILY INTERVAL=${interval} exceeds 31` };
  } else if (freq === 'WEEKLY') {
    if (interval !== 1) return { unsupportedReason: `WEEKLY INTERVAL=${interval} cannot be represented in 5-field cron` };
    if (pairs.has('BYMONTHDAY') || pairs.has('BYMONTH')) {
      return { unsupportedReason: 'WEEKLY with month filters is not supported' };
    }
    const days = pairs.has('BYDAY') ? parseWeekdays(pairs.get('BYDAY')!) : [0];
    if (!days) return { unsupportedReason: 'invalid BYDAY' };
    const minExpr = minutes.join(',');
    const hourExpr = hours ? hours.join(',') : String(dtstartParts.hour ?? 9);
    schedule = `${minExpr} ${hourExpr} * * ${days.join(',')}`;
  } else if (freq === 'MONTHLY') {
    if (interval !== 1) return { unsupportedReason: `MONTHLY INTERVAL=${interval} cannot be represented in 5-field cron` };
    if (pairs.has('BYDAY')) return { unsupportedReason: 'MONTHLY nth-weekday rules are not supported in standard cron' };
    const monthDays = pairs.has('BYMONTHDAY') ? parseIntList(pairs.get('BYMONTHDAY'), 1, 31) : [dtstartParts.day ?? 1];
    if (!monthDays) return { unsupportedReason: 'invalid BYMONTHDAY' };
    const months = pairs.has('BYMONTH') ? parseIntList(pairs.get('BYMONTH'), 1, 12) : null;
    if (pairs.has('BYMONTH') && !months) return { unsupportedReason: 'invalid BYMONTH' };
    const minExpr = minutes.join(',');
    const hourExpr = hours ? hours.join(',') : String(dtstartParts.hour ?? 9);
    schedule = `${minExpr} ${hourExpr} ${monthDays.join(',')} ${months ? months.join(',') : '*'} *`;
  } else if (freq === 'YEARLY') {
    if (interval !== 1 || pairs.has('BYDAY')) return { unsupportedReason: 'complex YEARLY RRULE is not supported' };
    const monthDays = pairs.has('BYMONTHDAY') ? parseIntList(pairs.get('BYMONTHDAY'), 1, 31) : [dtstartParts.day ?? 1];
    const months = pairs.has('BYMONTH') ? parseIntList(pairs.get('BYMONTH'), 1, 12) : [1];
    if (!monthDays || !months) return { unsupportedReason: 'invalid YEARLY date parts' };
    const minExpr = minutes.join(',');
    const hourExpr = hours ? hours.join(',') : String(dtstartParts.hour ?? 9);
    schedule = `${minExpr} ${hourExpr} ${monthDays.join(',')} ${months.join(',')} *`;
  } else {
    return { unsupportedReason: `unsupported RRULE FREQ=${freq || 'empty'}` };
  }

  if (nextScheduledSlot(schedule, timezone ?? null, now) === null) {
    return { unsupportedReason: `converted cron "${schedule}" did not produce a valid schedule` };
  }
  return { schedule, ...(timezone ? { timezone } : {}), deleteAfterRun };
}

function parseWeekdays(raw: string): number[] | null {
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const key = part.trim().toUpperCase();
    const mapped = WEEKDAY_MAP[key];
    if (mapped === undefined) return null;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out.length ? out.sort((a, b) => a - b) : null;
}

export function importedCronTaskId(providerId: string, sourceId: string, workdir?: string): string {
  const digest = createHash('sha256').update(`${providerId}\0${sourceId}\0${workdir ?? ''}`).digest('hex').slice(0, 16);
  return `ext-${providerId}-${digest}`;
}

interface RawCodexAutomation {
  id: string;
  name: string;
  prompt: string;
  status: string;
  cwds: string[];
  projectId?: string;
  remoteHost?: string;
  rrule?: string;
  kind?: string;
  notificationPolicy?: string;
  reasoningEffort?: string;
  createdAt?: number;
  updatedAt: number;
}

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim());
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim());
    } catch { /* ignore malformed JSON */ }
  }
  return [];
}

async function readCodexAutomations(home: string, signal: AbortSignal): Promise<RawCodexAutomation[]> {
  const byId = new Map<string, RawCodexAutomation>();
  const codexRoot = join(home, '.codex');
  if (!await directory(codexRoot)) return [];

  for (const dbRelative of ['sqlite/codex.db', 'sqlite/codex-dev.db']) {
    const dbPath = join(codexRoot, dbRelative);
    if (!await present(dbPath)) continue;
    try {
      const canonicalDb = await withinSource(dbPath, codexRoot);
      const db = new DatabaseSync(canonicalDb, { readOnly: true });
      try {
        const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automations'").get();
        if (hasTable) {
          const cols = new Set((db.prepare('PRAGMA table_info(automations)').all() as Array<{ name: string }>).map(col => col.name));
          const selectCols = ['id', 'name', 'prompt', 'status', 'cwds', 'rrule', 'created_at', 'updated_at']
            .concat(['kind', 'notification_policy', 'reasoning_effort', 'project_id', 'remote_host'].filter(col => cols.has(col)))
            .join(', ');
          const rows = db.prepare(`SELECT ${selectCols} FROM automations`).all() as Array<Record<string, unknown>>;
          for (const row of rows) {
            checkCancelled(signal);
            const id = string(row.id).trim();
            const status = string(row.status).trim().toUpperCase() || 'ACTIVE';
            if (!id) continue;
            const updatedAt = Number.isFinite(Number(row.updated_at)) ? Math.trunc(Number(row.updated_at)) : 0;
            const existing = byId.get(id);
            if (existing && existing.updatedAt > updatedAt) continue;
            if (status === 'DELETED') { byId.delete(id); continue; }
            const projectId = string(row.project_id).trim();
            const remoteHost = string(row.remote_host).trim();
            byId.set(id, {
              id,
              name: string(row.name).trim(),
              prompt: string(row.prompt).trim(),
              status,
              cwds: parseStringArray(row.cwds),
              ...(projectId ? { projectId } : {}),
              ...(remoteHost ? { remoteHost } : {}),
              ...(typeof row.rrule === 'string' ? { rrule: row.rrule } : {}),
              ...(typeof row.kind === 'string' ? { kind: row.kind } : {}),
              ...(typeof row.notification_policy === 'string' ? { notificationPolicy: row.notification_policy } : {}),
              ...(typeof row.reasoning_effort === 'string' ? { reasoningEffort: row.reasoning_effort } : {}),
              ...(Number.isFinite(Number(row.created_at)) && Number(row.created_at) > 0 ? { createdAt: Math.trunc(Number(row.created_at)) } : {}),
              updatedAt,
            });
          }
        }
      } finally {
        db.close();
      }
    } catch {
      checkCancelled(signal);
    }
  }

  const tomlRoot = join(codexRoot, 'automations');
  if (await directory(tomlRoot)) {
    for (const folder of await names(tomlRoot)) {
      checkCancelled(signal);
      const dirPath = join(tomlRoot, folder);
      try {
        const st = await lstat(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const filePath = join(dirPath, 'automation.toml');
        if (!await present(filePath)) continue;
        const bytes = await sourceBytes(filePath, 1024 ** 2, signal, tomlRoot);
        const doc = object(TOML.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        const id = string(doc.id).trim() || folder;
        const status = string(doc.status).trim().toUpperCase() || 'ACTIVE';
        const updatedAt = Number.isFinite(Number(doc.updated_at)) ? Math.trunc(Number(doc.updated_at)) : Math.trunc(st.mtimeMs);
        const existing = byId.get(id);
        if (existing && existing.updatedAt > updatedAt) continue;
        if (status === 'DELETED') { byId.delete(id); continue; }
        const projectId = string(doc.project_id).trim();
        const remoteHost = string(doc.remote_host).trim();
        byId.set(id, {
          id,
          name: string(doc.name).trim(),
          prompt: string(doc.prompt).trim(),
          status,
          cwds: parseStringArray(doc.cwds),
          ...(projectId ? { projectId } : {}),
          ...(remoteHost ? { remoteHost } : {}),
          ...(typeof doc.rrule === 'string' ? { rrule: doc.rrule } : {}),
          ...(typeof doc.kind === 'string' ? { kind: doc.kind } : {}),
          ...(typeof doc.notification_policy === 'string' ? { notificationPolicy: doc.notification_policy } : {}),
          ...(typeof doc.reasoning_effort === 'string' ? { reasoningEffort: doc.reasoning_effort } : {}),
          ...(Number.isFinite(Number(doc.created_at)) && Number(doc.created_at) > 0 ? { createdAt: Math.trunc(Number(doc.created_at)) } : {}),
          updatedAt,
        });
      } catch {
        checkCancelled(signal);
      }
    }
  }

  return [...byId.values()];
}

async function normalizeTaskWorkdir(raw: string, home: string, configRoot: string, providers: ExternalProvider[]): Promise<string | undefined> {
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  const dir = await directory(trimmed);
  if (!dir) return undefined;
  const canonical = await realpath(dir).catch(() => resolve(dir));
  const fsRoot = parse(canonical).root;
  const canonicalHome = await realpath(home).catch(() => resolve(home));
  const internalRoots = await Promise.all(
    [configRoot, ...providers.flatMap(p => [...p.homeDirs, ...p.extraDataDirs, ...p.sessionRoots])]
      .map(base => realpath(base).catch(() => resolve(base))),
  );
  if (canonical === fsRoot || canonical === canonicalHome || internalRoots.some(base => pathInside(canonical, base))) return undefined;
  return dir;
}

export async function discoverExternalCronTasks(
  provider: ExternalProvider,
  options: {
    home: string;
    configRoot: string;
    providers: ExternalProvider[];
    cwd?: string;
    now?: number;
    existingTasks?: JsonObject[];
    codexStore?: CodexStoreSnapshot;
  },
  signal: AbortSignal,
): Promise<{ tasks: DiscoveredCronTask[]; skipped: string[] }> {
  const now = options.now ?? Date.now();
  const tasks: DiscoveredCronTask[] = [];
  const skipped: string[] = [];
  const targetCwd = options.cwd ? await realpath(options.cwd).catch(() => resolve(options.cwd!)) : undefined;

  if (provider.id === 'codex') {
    const automations = await readCodexAutomations(options.home, signal);
    let codexStore = options.codexStore;
    if (!codexStore && automations.some(entry => entry.cwds.length === 0 && Boolean(entry.projectId))) {
      codexStore = await loadCodexStoreSnapshot(options.home, options.configRoot, options.providers, signal);
    }

    for (const entry of automations) {
      checkCancelled(signal);
      const label = entry.name || entry.id;
      if (!entry.prompt) {
        skipped.push(`${provider.name} scheduled task "${label}": prompt is empty`);
        continue;
      }
      if (entry.remoteHost) {
        skipped.push(`${provider.name} scheduled task "${label}": remote host automation is not supported locally`);
        continue;
      }
      if (entry.kind && entry.kind !== 'cron') {
        skipped.push(`${provider.name} scheduled task "${label}": ${entry.kind} automation requires source session state`);
        continue;
      }

      const rawCandidates = [...entry.cwds];
      if (!rawCandidates.length && entry.projectId) {
        const mappedRoots = codexStore?.projectRootsById.get(entry.projectId);
        if (mappedRoots?.length) rawCandidates.push(...mappedRoots);
      }

      const validCwds: string[] = [];
      for (const candidate of rawCandidates) {
        const normalized = await normalizeCodexProjectRoot(candidate, options.home, options.configRoot, options.providers)
          ?? await normalizeTaskWorkdir(candidate, options.home, options.configRoot, options.providers);
        if (normalized && !validCwds.includes(normalized)) validCwds.push(normalized);
      }
      const uniqueCwds = unique(validCwds);

      let targetWorkdirs: Array<string | undefined> = [];
      if (targetCwd) {
        const matched: string[] = [];
        for (const candidate of uniqueCwds) {
          const canonicalCandidate = await realpath(candidate).catch(() => resolve(candidate));
          if (pathInside(canonicalCandidate, targetCwd)) matched.push(options.cwd!);
        }
        if (!matched.length) continue;
        targetWorkdirs = unique(matched);
      } else if (uniqueCwds.length === 0) {
        targetWorkdirs = [undefined];
      } else {
        targetWorkdirs = uniqueCwds;
      }

      const converted = convertRruleToCron(entry.rrule, now);
      if ('unsupportedReason' in converted) {
        skipped.push(`${provider.name} scheduled task "${label}": ${converted.unsupportedReason}`);
        continue;
      }

      const thinking = validThinkingLevel(entry.reasoningEffort) ? entry.reasoningEffort : undefined;
      const notificationPolicy: 'all_runs' | 'failed_runs_only' = entry.notificationPolicy === 'all_runs' ? 'all_runs' : 'failed_runs_only';
      const enabled = entry.status === 'ACTIVE';

      for (const workdir of targetWorkdirs) {
        const suffix = !targetCwd && targetWorkdirs.length > 1 && workdir ? ` (${workdir.split(/[\\/]/).pop()})` : '';
        const name = (entry.name || clippedLine(entry.prompt)) + suffix;
        tasks.push({
          id: importedCronTaskId(provider.id, entry.id, workdir),
          sourceId: entry.id,
          name,
          schedule: converted.schedule,
          ...(converted.timezone ? { timezone: converted.timezone } : {}),
          prompt: entry.prompt,
          enabled,
          deleteAfterRun: converted.deleteAfterRun,
          ...(workdir ? { workdir } : {}),
          ...(thinking ? { thinking } : {}),
          notificationPolicy,
          createdBy: 'external-import:codex',
          ...(entry.createdAt ? { createdAt: entry.createdAt > 10_000_000_000 ? entry.createdAt : entry.createdAt * 1000 } : {}),
        });
      }
    }
  } else if (provider.id === 'claude-code') {
    const baseDir = options.cwd ?? options.home;
    const filePath = join(baseDir, '.claude/scheduled_tasks.json');
    if (await present(filePath)) {
      const doc = await sourceJson(filePath, signal, dirname(filePath));
      const rawTasks = Array.isArray(doc?.tasks) ? doc!.tasks : [];
      for (const raw of rawTasks) {
        checkCancelled(signal);
        const item = object(raw);
        const sourceId = string(item.id).trim();
        const schedule = string(item.cron).trim();
        const prompt = string(item.prompt).trim();
        if (!sourceId || !prompt || !schedule) continue;
        if (nextScheduledSlot(schedule, null, now) === null) {
          skipped.push(`${provider.name} scheduled task "${clippedLine(prompt)}": invalid cron "${schedule}"`);
          continue;
        }
        const workdir = options.cwd;
        tasks.push({
          id: importedCronTaskId(provider.id, sourceId, workdir),
          sourceId,
          name: clippedLine(prompt),
          schedule,
          prompt,
          enabled: true,
          deleteAfterRun: item.recurring !== true,
          ...(workdir ? { workdir } : {}),
          notificationPolicy: 'failed_runs_only',
          createdBy: 'external-import:claude-code',
          ...(Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0
            ? { createdAt: Number(item.createdAt) > 10_000_000_000 ? Math.trunc(Number(item.createdAt)) : Math.trunc(Number(item.createdAt) * 1000) }
            : {}),
        });
      }
    }
  }

  if (options.existingTasks?.length) {
    const existingById = new Map(options.existingTasks.map(row => [string(row.id), row]));
    const filtered = tasks.filter(candidate => {
      const prior = existingById.get(candidate.id);
      if (!prior) return true;
      const sameSchedule = string(prior.schedule) === candidate.schedule;
      const samePrompt = string(prior.prompt) === candidate.prompt;
      const sameTz = (string(prior.timezone) || '') === (candidate.timezone ?? '');
      const sameWorkdir = (string(prior.workdir) || '') === (candidate.workdir ?? '');
      return !(sameSchedule && samePrompt && sameTz && sameWorkdir);
    });
    return { tasks: filtered, skipped };
  }

  return { tasks, skipped };
}
