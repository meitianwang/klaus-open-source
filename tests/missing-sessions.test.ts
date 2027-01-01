import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createMissingSessionScanner, scanAndBackfillMissingSessions } from '../main/sessions/missing-sessions';
import { readSessionListSnapshot, writeSessionListSnapshot } from '../main/services/session-list-cache';
import { withSettingsDb, withSettingsTransaction } from '../main/services/settings';

function createTempConfigRoot(): string {
  return mkdtempSync(join(tmpdir(), 'klaus-missing-sessions-'));
}

function writeRollout(
  dir: string,
  fileName: string,
  meta: Record<string, unknown>,
  extraLines: string[] = [],
): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, fileName);
  const header = JSON.stringify({ kind: 'session_meta', schemaVersion: 3, meta });
  writeFileSync(filePath, [header, ...extraLines].join('\n') + '\n', 'utf8');
  return filePath;
}

describe('missing-sessions JSONL reconciliation', () => {
  it('backfills missing active and archived rollouts without mutating existing rows, JSONL files, or archive state', () => {
    const configRoot = createTempConfigRoot();
    try {
      const sessionsDir = join(configRoot, 'sessions');
      const archivedDir = join(sessionsDir, 'archived');

      // Existing indexed active session with custom title and workdir.
      const existingFile = writeRollout(sessionsDir, '1700000001-sess-existing.jsonl', {
        id: 'sess-existing',
        createdAt: 1700000001000,
        cwd: '/tmp/original-cwd',
        model: 'test-model',
        title: 'Header Title',
      });
      withSettingsTransaction(configRoot, db => {
        db.exec('CREATE TABLE IF NOT EXISTS session_recency (session_id TEXT PRIMARY KEY, sort_at INTEGER NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS session_titles (session_id TEXT PRIMARY KEY, title TEXT, source TEXT, ai_title_attempted_at INTEGER, updated_at INTEGER NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS session_workdirs (session_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, updated_at INTEGER NOT NULL)');
        db.prepare('INSERT INTO session_recency (session_id, sort_at) VALUES (?, ?)').run('sess-existing', 1700000009000);
        db.prepare('INSERT INTO session_titles (session_id, title, source, ai_title_attempted_at, updated_at) VALUES (?, ?, ?, NULL, ?)').run('sess-existing', 'Custom User Title', 'custom', 1700000009000);
        db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?)').run('sess-existing', '/tmp/user-chosen-cwd', 1700000009000);
      });
      writeSessionListSnapshot('active', [{
        id: 'sess-existing',
        title: 'Custom User Title',
        workdir: '/tmp/user-chosen-cwd',
        updatedAt: 1700000009000,
        archived: false,
      }], configRoot);

      // Missing active rollout (untitled, derives provisional title from first user message).
      const missingActiveFile = writeRollout(
        sessionsDir,
        '1700000002-sess-missing-active.jsonl',
        {
          id: 'sess-missing-active',
          createdAt: 1700000002000,
          cwd: '/tmp/project-alpha',
          model: 'test-model',
        },
        [
          JSON.stringify({
            kind: 'message',
            message: {
              type: 'user',
              uuid: 'u-1',
              content: [{ type: 'text', text: 'Investigate workspace search ranking' }],
            },
          }),
        ],
      );

      // Missing archived rollout (must stay archived, never promoted to active).
      const missingArchivedFile = writeRollout(archivedDir, '1700000003-sess-missing-archived.jsonl', {
        id: 'sess-missing-archived',
        createdAt: 1700000003000,
        cwd: '/tmp/project-beta',
        model: 'test-model',
        title: 'Archived Release Checklist',
      });

      // Snapshot raw JSONL contents & mtimes to prove files are never mutated.
      const beforeBytes = {
        existing: readFileSync(existingFile, 'utf8'),
        active: readFileSync(missingActiveFile, 'utf8'),
        archived: readFileSync(missingArchivedFile, 'utf8'),
      };
      const beforeMtimes = {
        existing: statSync(existingFile).mtimeMs,
        active: statSync(missingActiveFile).mtimeMs,
        archived: statSync(missingArchivedFile).mtimeMs,
      };

      const first = scanAndBackfillMissingSessions({
        configRoot,
        indexedActiveIds: new Set(['sess-existing']),
        indexedArchivedIds: new Set(),
      });

      assert.equal(first.scanned, 3);
      assert.equal(first.recovered, 2);
      assert.equal(first.recoveredActive, 1);
      assert.equal(first.recoveredArchived, 1);
      assert.equal(first.alreadyIndexed, 1);
      assert.equal(first.skipped, 0);
      assert.deepEqual([...first.recoveredIds].sort(), ['sess-missing-active', 'sess-missing-archived']);

      // Raw JSONL files remain byte-identical and untouched.
      assert.equal(readFileSync(existingFile, 'utf8'), beforeBytes.existing);
      assert.equal(readFileSync(missingActiveFile, 'utf8'), beforeBytes.active);
      assert.equal(readFileSync(missingArchivedFile, 'utf8'), beforeBytes.archived);
      assert.equal(statSync(existingFile).mtimeMs, beforeMtimes.existing);
      assert.equal(statSync(missingActiveFile).mtimeMs, beforeMtimes.active);
      assert.equal(statSync(missingArchivedFile).mtimeMs, beforeMtimes.archived);

      // Existing indexed metadata was never overwritten.
      withSettingsDb(configRoot, db => {
        const existingTitle = db.prepare('SELECT title, source FROM session_titles WHERE session_id = ?').get('sess-existing') as { title: string; source: string };
        const existingWorkdir = db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get('sess-existing') as { workdir: string };
        const existingRecency = db.prepare('SELECT sort_at FROM session_recency WHERE session_id = ?').get('sess-existing') as { sort_at: number };
        assert.equal(existingTitle.title, 'Custom User Title');
        assert.equal(existingTitle.source, 'custom');
        assert.equal(existingWorkdir.workdir, '/tmp/user-chosen-cwd');
        assert.equal(existingRecency.sort_at, 1700000009000);

        const activeTitle = db.prepare('SELECT title, source FROM session_titles WHERE session_id = ?').get('sess-missing-active') as { title: string; source: string };
        assert.equal(activeTitle.title, 'Investigate workspace search ranking');
        assert.equal(activeTitle.source, 'provisional');

        const archivedTitle = db.prepare('SELECT title, source FROM session_titles WHERE session_id = ?').get('sess-missing-archived') as { title: string; source: string };
        assert.equal(archivedTitle.title, 'Archived Release Checklist');
        assert.equal(archivedTitle.source, 'seed');
      });

      // Active and archived snapshot partitions keep strict archive boundaries.
      const activeSnap = readSessionListSnapshot('active', configRoot) ?? [];
      const archivedSnap = readSessionListSnapshot('archived', configRoot) ?? [];
      const activeIds = activeSnap.map(row => String((row as Record<string, unknown>).id));
      const archivedIds = archivedSnap.map(row => String((row as Record<string, unknown>).id));
      assert.deepEqual(activeIds.sort(), ['sess-existing', 'sess-missing-active']);
      assert.deepEqual(archivedIds, ['sess-missing-archived']);
      assert.equal((archivedSnap[0] as Record<string, unknown>).archived, true);

      // Second run is strictly idempotent.
      const second = scanAndBackfillMissingSessions({
        configRoot,
        indexedActiveIds: new Set(['sess-existing', 'sess-missing-active']),
        indexedArchivedIds: new Set(['sess-missing-archived']),
      });
      assert.equal(second.scanned, 3);
      assert.equal(second.recovered, 0);
      assert.equal(second.alreadyIndexed, 3);
      assert.equal(second.skipped, 0);
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  it('safely skips empty, corrupt, non-main, internal, and excluded rollout files', () => {
    const configRoot = createTempConfigRoot();
    try {
      const sessionsDir = join(configRoot, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(join(sessionsDir, '1700000001-empty.jsonl'), '', 'utf8');
      writeFileSync(join(sessionsDir, '1700000002-corrupt.jsonl'), '{not valid json\n', 'utf8');
      writeFileSync(join(sessionsDir, '1700000003-wrong-kind.jsonl'), JSON.stringify({ kind: 'message', text: 'hi' }) + '\n', 'utf8');
      writeRollout(sessionsDir, '1700000004-side.jsonl', {
        id: 'sess-side',
        createdAt: 1700000004000,
        cwd: '/tmp/repo',
        model: 'm',
        role: 'side_task',
      });
      writeRollout(sessionsDir, '1700000005-internal.jsonl', {
        id: '__internal_probe',
        createdAt: 1700000005000,
        cwd: '/tmp/repo',
        model: 'm',
      });
      writeRollout(sessionsDir, '1700000006-subagent.jsonl', {
        id: 'sess-child',
        createdAt: 1700000006000,
        cwd: '/tmp/repo',
        model: 'm',
        parentThreadId: 'sess-parent',
      });
      writeRollout(sessionsDir, '1700000007-deleted.jsonl', {
        id: 'sess-deleted',
        createdAt: 1700000007000,
        cwd: '/tmp/repo',
        model: 'm',
      });

      const result = scanAndBackfillMissingSessions({
        configRoot,
        excludedIds: new Set(['sess-deleted']),
      });
      assert.equal(result.scanned, 7);
      assert.equal(result.recovered, 0);
      assert.equal(result.skipped, 7);
      assert.equal(result.alreadyIndexed, 0);
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  it('prunes shadowed null header-cache entries without disturbing healthy entries', () => {
    const configRoot = createTempConfigRoot();
    try {
      const sessionsDir = join(configRoot, 'sessions');
      writeRollout(sessionsDir, '1700000001-good.jsonl', {
        id: 'sess-good',
        createdAt: 1700000001000,
        cwd: '/tmp/repo',
        model: 'm',
        title: 'Good',
      });
      writeRollout(sessionsDir, '1700000002-shadowed.jsonl', {
        id: 'sess-shadowed',
        createdAt: 1700000002000,
        cwd: '/tmp/repo',
        model: 'm',
        title: 'Shadowed',
      });
      const cachePath = join(sessionsDir, '.session-header-index-v1.json');
      writeFileSync(cachePath, JSON.stringify({
        version: 1,
        files: {
          '1700000001-good.jsonl': { stamp: { length: 1, identity: [] }, line: '{"kind":"session_meta"}' },
          '1700000002-shadowed.jsonl': { stamp: { length: 1, identity: [] }, line: null },
        },
      }), 'utf8');

      const first = scanAndBackfillMissingSessions({ configRoot });
      assert.equal(first.recovered, 2);
      const cacheAfter = JSON.parse(readFileSync(cachePath, 'utf8')) as { version: number; files: Record<string, unknown> };
      assert.ok('1700000001-good.jsonl' in cacheAfter.files);
      assert.ok(!('1700000002-shadowed.jsonl' in cacheAfter.files));

      // Re-scanning after cache repair is idempotent.
      const second = scanAndBackfillMissingSessions({ configRoot });
      assert.equal(second.recovered, 0);
      assert.equal(second.alreadyIndexed, 2);
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  it('shares one in-flight promise across concurrent scan invocations', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scan = createMissingSessionScanner(async () => {
      calls++;
      await gate;
      return {
        scanned: 2,
        recovered: 1,
        recoveredActive: 1,
        recoveredArchived: 0,
        skipped: 0,
        alreadyIndexed: 1,
        recoveredIds: ['sess-1'],
      };
    });

    const p1 = scan();
    const p2 = scan();
    assert.strictEqual(p1, p2);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.deepEqual(r1, r2);

    // Subsequent call after completion starts a fresh scan.
    await scan();
    assert.equal(calls, 2);
  });

  it('skips hidden sessions/.segments cold-segment trees without reporting ghost sessions while recovering segmented hot rollouts', () => {
    const configRoot = createTempConfigRoot();
    try {
      const sessionsDir = join(configRoot, 'sessions');
      const segActiveDir = join(sessionsDir, '.segments', 'sess-segmented');
      const segGhostDir = join(sessionsDir, '.segments', 'sess-ghost');
      mkdirSync(segActiveDir, { recursive: true });
      mkdirSync(segGhostDir, { recursive: true });

      // Cold segment files and manifest inside .segments must never be scanned as sessions.
      writeFileSync(join(segActiveDir, 'manifest.json'), JSON.stringify({ version: 2, threadId: 'sess-segmented', segments: [] }), 'utf8');
      writeFileSync(join(segActiveDir, 'seg-000001-deadbeefcafebabe.jsonl.zst'), 'compressed-cold-bytes', 'utf8');
      writeRollout(segGhostDir, '1700000099-sess-ghost.jsonl', {
        id: 'sess-ghost',
        createdAt: 1700000099000,
        cwd: '/tmp/ghost',
        model: 'test-model',
        title: 'Ghost Inside Hidden Segments',
      });

      // Segmented hot rollout with cold_segment_anchor at line 1 recovers normally.
      writeRollout(
        sessionsDir,
        '1700000010-sess-segmented.jsonl',
        {
          id: 'sess-segmented',
          createdAt: 1700000010000,
          cwd: '/tmp/project-seg',
          model: 'test-model',
        },
        [
          JSON.stringify({
            kind: 'event',
            event: 'cold_segment_anchor',
            payload: { version: 2, threadId: 'sess-segmented', segmentCount: 1 },
          }),
          JSON.stringify({
            kind: 'message',
            message: {
              type: 'user',
              uuid: 'u-hot-tail',
              content: [{ type: 'text', text: 'Resume from hot tail after cold segment split' }],
            },
          }),
        ],
      );

      const res = scanAndBackfillMissingSessions({ configRoot });
      assert.equal(res.scanned, 1);
      assert.equal(res.recovered, 1);
      assert.deepEqual(res.recoveredIds, ['sess-segmented']);
      assert.ok(!res.recoveredIds.includes('sess-ghost'));
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });
});
