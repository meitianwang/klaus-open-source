import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { atomicDocument, managedPath, readDocument } from '../extensions/file-store';
import { object, SerialMutations } from '../service-types';
import { isDiagnosticCode, type MediaFailure } from './errors';

const file = 'logs/image-failures.json';
const maxBytes = 64 * 1024;
const maxEntries = 100;
const maxAge = 24 * 60 * 60 * 1000;
const sessionKey = (id: string): string => createHash('sha256').update(id).digest('hex');
type Entry = MediaFailure & { session: string; atMs: number };

// Rebuild every row on both sides of persistence. A modified log must never become
// a way to attach arbitrary text, request bodies or other log fields to a report.
function entry(raw: unknown, now: number): Entry | undefined {
  const { session, atMs, stage, code, httpStatus } = object(raw);
  if (typeof session !== 'string' || !/^[a-f0-9]{64}$/u.test(session) ||
      typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs > now || atMs < now - maxAge ||
      (stage !== 'request' && stage !== 'response' && stage !== 'generation') ||
      typeof code !== 'string' || !isDiagnosticCode(code)) return;
  const row: Entry = { session, atMs, stage, code };
  if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) row.httpStatus = httpStatus;
  return row;
}

export class ImageFailureLog {
  private readonly writes = new SerialMutations();
  constructor(private readonly root: string, private readonly now = Date.now) {}

  private async read(now: number): Promise<Entry[]> {
    try {
      const path = await managedPath(this.root, file);
      if (!(await lstat(path)).isFile()) return [];
      const rows: unknown = JSON.parse(await readDocument(path, maxBytes));
      if (!Array.isArray(rows)) return [];
      return rows.slice(-maxEntries).map(row => entry(row, now)).filter(row => row !== undefined);
    } catch { return []; }
  }

  record(sessionId: string, failure: MediaFailure): Promise<void> {
    const atMs = this.now();
    return this.writes.run(async () => {
      const row = entry({ ...failure, session: sessionKey(sessionId), atMs }, atMs);
      if (!row) return;
      const rows = await this.read(atMs);
      rows.push(row);
      await atomicDocument(this.root, file, JSON.stringify(rows.slice(-maxEntries)), false, maxBytes);
    }).catch(() => { /* A diagnostic write must never replace the generation error. */ });
  }

  async recent(sessionId: string): Promise<Omit<Entry, 'session'>[]> {
    const key = sessionKey(sessionId);
    const rows = await this.writes.run(() => this.read(this.now()));
    return rows.filter(row => row.session === key).slice(-5)
      .map(({ session, ...diagnostic }) => diagnostic);
  }
}
