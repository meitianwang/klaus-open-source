import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateFileMode } from './private-file';

export const COMPUTER_USE_TASK_NOTES_FILE = 'computer-use-task-notes.json';
export const DEFAULT_TASK_RETENTION_DAYS = 30;
export const DEFAULT_MAX_NOTES_PER_TASK = 10;
export const DEFAULT_MAX_WORDS_PER_NOTE = 500;
export const DEFAULT_CONTEXT_RESET_PERCENT = 75;

export interface TaskNoteItem {
  id: string;
  sessionId: string;
  title: string;
  content: string;
  author: 'model' | 'user';
  done?: boolean;
  wordCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskNotesConfig {
  retentionDays: number;
  maxNotesPerTask: number;
  maxWordsPerNote: number;
  contextResetPercent: number;
}

interface PersistedTaskNotes {
  version: 1;
  config: TaskNotesConfig;
  notes: TaskNoteItem[];
}

export interface ClearCompletedTaskNotesResult {
  removedNotes: number;
  keptNotes: number;
  protectedSessions: string[];
}

/** Count words across Latin tokens and CJK ideographs so limits work equally across languages. */
export function countNoteWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g);
  const nonCjk = trimmed.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, ' ').trim();
  const latinWords = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  return latinWords + (cjkMatches ? cjkMatches.length : 0);
}

/** Clamp note content to the configured maximum word budget without corrupting UTF-16 surrogates. */
export function clampNoteWords(text: string, maxWords: number): { content: string; wordCount: number; truncated: boolean } {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  const total = countNoteWords(cleaned);
  if (total <= maxWords) return { content: cleaned, wordCount: total, truncated: false };
  const tokens = cleaned.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]|\S+|\s+/g) ?? [];
  let words = 0;
  let out = '';
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      if (words < maxWords) out += token;
      continue;
    }
    if (words >= maxWords) break;
    out += token;
    words++;
  }
  return { content: `${out.trimEnd()}…`, wordCount: maxWords, truncated: true };
}

function clampConfig(raw?: Partial<TaskNotesConfig>): TaskNotesConfig {
  const num = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
  return {
    retentionDays: num(raw?.retentionDays, DEFAULT_TASK_RETENTION_DAYS, 1, 365),
    maxNotesPerTask: num(raw?.maxNotesPerTask, DEFAULT_MAX_NOTES_PER_TASK, 1, 50),
    maxWordsPerNote: num(raw?.maxWordsPerNote, DEFAULT_MAX_WORDS_PER_NOTE, 50, 2000),
    contextResetPercent: num(raw?.contextResetPercent, DEFAULT_CONTEXT_RESET_PERCENT, 50, 95),
  };
}

/**
 * Structured task-scoped working memory shared between the model and user.
 * Stored inside the existing desktop config directory with 0o600 permissions
 * rather than creating a separate account database.
 */
export class ComputerUseTaskNotes {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private config: TaskNotesConfig;
  private notes: TaskNoteItem[] = [];

  constructor(configRoot: string, options?: { now?: () => number; log?: (message: string) => void }) {
    this.filePath = join(configRoot, COMPUTER_USE_TASK_NOTES_FILE);
    this.now = options?.now ?? (() => Date.now());
    this.log = options?.log;
    this.config = clampConfig();
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedTaskNotes>;
      this.config = clampConfig(parsed.config);
      if (Array.isArray(parsed.notes)) {
        this.notes = parsed.notes.filter((item): item is TaskNoteItem =>
          Boolean(item && typeof item.id === 'string' && typeof item.sessionId === 'string'
            && typeof item.title === 'string' && typeof item.content === 'string'));
      }
      this.pruneExpired(false);
    } catch (error) {
      this.log?.(`task-notes load failed: ${error instanceof Error ? error.message : String(error)}`);
      this.notes = [];
    }
  }

  private save(): void {
    try {
      const dir = dirname(this.filePath);
      ensurePrivateDirectory(dir);
      const payload: PersistedTaskNotes = {
        version: 1,
        config: this.config,
        notes: this.notes,
      };
      const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      ensurePrivateFileMode(tmp);
      renameSync(tmp, this.filePath);
      ensurePrivateFileMode(this.filePath);
    } catch (error) {
      this.log?.(`task-notes save failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  getConfig(): TaskNotesConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<TaskNotesConfig>): TaskNotesConfig {
    this.config = clampConfig({ ...this.config, ...patch });
    this.pruneExpired(false);
    this.save();
    return this.getConfig();
  }

  list(sessionId?: string): TaskNoteItem[] {
    this.pruneExpired(true);
    const filtered = sessionId
      ? this.notes.filter(item => item.sessionId === sessionId)
      : this.notes;
    return filtered
      .slice()
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(item => ({ ...item }));
  }

  upsert(input: {
    id?: string;
    sessionId: string;
    title: string;
    content: string;
    author: 'model' | 'user';
  }): { note: TaskNoteItem; truncated: boolean } {
    this.pruneExpired(false);
    const sessionId = input.sessionId.trim();
    const title = input.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    if (!sessionId) throw new Error('Task note sessionId is required');
    if (!title) throw new Error('Task note title is required');
    const clamped = clampNoteWords(input.content, this.config.maxWordsPerNote);
    if (!clamped.content) throw new Error('Task note content is required');

    const nowIso = new Date(this.now()).toISOString();
    const existingIndex = this.notes.findIndex(item =>
      (input.id && item.id === input.id)
      || (item.sessionId === sessionId && item.title.toLowerCase() === title.toLowerCase()));

    let saved: TaskNoteItem;
    if (existingIndex >= 0) {
      const prior = this.notes[existingIndex]!;
      saved = {
        ...prior,
        title,
        content: clamped.content,
        author: input.author,
        wordCount: clamped.wordCount,
        updatedAt: nowIso,
      };
      this.notes[existingIndex] = saved;
    } else {
      const sessionNotes = this.notes.filter(item => item.sessionId === sessionId);
      if (sessionNotes.length >= this.config.maxNotesPerTask) {
        // Evict the oldest note in the same session to stay strictly within cap.
        const oldest = sessionNotes.slice().sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0];
        if (oldest) {
          this.notes = this.notes.filter(item => item.id !== oldest.id);
        }
      }
      saved = {
        id: input.id && input.id.trim() ? input.id.trim() : randomUUID(),
        sessionId,
        title,
        content: clamped.content,
        author: input.author,
        wordCount: clamped.wordCount,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.notes.push(saved);
    }

    this.save();
    return { note: { ...saved }, truncated: clamped.truncated };
  }

  toggleDone(noteId: string, done?: boolean): TaskNoteItem | undefined {
    const idx = this.notes.findIndex(item => item.id === noteId);
    if (idx < 0) return undefined;
    const prev = this.notes[idx]!;
    const nextDone = typeof done === 'boolean' ? done : !Boolean(prev.done);
    const updated: TaskNoteItem = {
      ...prev,
      done: nextDone,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.notes[idx] = updated;
    this.save();
    return { ...updated };
  }

  remove(noteId: string): boolean {
    const before = this.notes.length;
    this.notes = this.notes.filter(item => item.id !== noteId);
    if (this.notes.length === before) return false;
    this.save();
    return true;
  }

  /**
   * Delete completed task notes while strictly preserving every note belonging
   * to an active or paused Computer Use session.
   */
  clearCompleted(protectedSessionIds: ReadonlySet<string>): ClearCompletedTaskNotesResult {
    const before = this.notes.length;
    const kept: TaskNoteItem[] = [];
    const protectedSeen = new Set<string>();
    for (const note of this.notes) {
      if (protectedSessionIds.has(note.sessionId)) {
        kept.push(note);
        protectedSeen.add(note.sessionId);
      }
    }
    this.notes = kept;
    if (kept.length !== before) this.save();
    return {
      removedNotes: before - kept.length,
      keptNotes: kept.length,
      protectedSessions: [...protectedSeen],
    };
  }

  /** Remove notes older than `config.retentionDays`. */
  pruneExpired(persistIfChanged = true): number {
    const cutoff = this.now() - this.config.retentionDays * 24 * 60 * 60 * 1000;
    const before = this.notes.length;
    this.notes = this.notes.filter(item => {
      const ts = Date.parse(item.updatedAt);
      return Number.isNaN(ts) || ts >= cutoff;
    });
    const removed = before - this.notes.length;
    if (removed > 0 && persistIfChanged) this.save();
    return removed;
  }

  /** Format a concise prompt block of existing notes for a session. */
  formatPromptSummary(sessionId: string): string | undefined {
    const items = this.list(sessionId);
    if (!items.length) return undefined;
    const lines = ['[task_notes] Shared working notes for this session:'];
    for (const item of items.slice(0, this.config.maxNotesPerTask)) {
      lines.push(`- ${item.title} (${item.author}): ${item.content}`);
    }
    return lines.join('\n');
  }
}
