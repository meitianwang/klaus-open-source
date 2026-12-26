import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scanAndBackfillMissingSessions } from '../main/sessions/missing-sessions';
import { ResumeLedger } from '../main/sessions/resume-ledger';
import { settingsDbPath, withSettingsTransaction } from '../main/services/settings';
import { ensureSessionVisualizationsDir } from '../main/services/visualizations';
import { WorkspaceStore } from '../main/services/workspaces';

function modeBits(path: string): number {
  return lstatSync(path).mode & 0o777;
}

describe('host session storage Unix permissions', { skip: process.platform === 'win32' }, () => {
  it('creates new session directories, indexes, ledgers, and SQLite files with owner-only modes under 0o022 umask', async () => {
    const previousUmask = process.umask(0o022);
    const root = mkdtempSync(join(tmpdir(), 'klaus-host-session-perms-'));
    try {
      const configRoot = join(root, 'profile');

      // 1. settings.db, its parent directory, and WAL/SHM sidecars while open.
      withSettingsTransaction(configRoot, db => {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('perm.check', '1');
        const dbPath = settingsDbPath(configRoot);
        assert.equal(modeBits(configRoot), 0o700);
        assert.equal(modeBits(dbPath), 0o600);
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = dbPath + suffix;
          if (existsSync(sidecar)) assert.equal(modeBits(sidecar), 0o600);
        }
      });

      // 2. Session scratch directory created by WorkspaceStore.
      const workspaces = new WorkspaceStore({
        configRoot,
        onSessionWorkdirChanged: () => {},
        push: () => {},
        pickDirectory: async () => null,
      });
      const sessionDir = await workspaces.sessionDirectory('sess-perm-1');
      assert.equal(modeBits(join(configRoot, 'sessions')), 0o700);
      assert.equal(modeBits(sessionDir), 0o700);

      // 3. Session visualizations directory.
      const visDir = ensureSessionVisualizationsDir(configRoot, 'sess-perm-1');
      assert.equal(modeBits(join(configRoot, 'visualizations')), 0o700);
      assert.equal(modeBits(visDir), 0o700);

      // 4. Resume ledger file and directory.
      const ledgerDir = join(root, 'ledger-root');
      const ledgerPath = join(ledgerDir, 'resume-ledger.json');
      const ledger = new ResumeLedger(ledgerPath);
      ledger.set(['sess-perm-1']);
      await ledger.flush();
      assert.equal(modeBits(ledgerDir), 0o700);
      assert.equal(modeBits(ledgerPath), 0o600);

      // 5. Missing-sessions header index cache rewrite keeps 0o600.
      const sessionsRoot = join(configRoot, 'sessions');
      const rolloutPath = join(sessionsRoot, '1766700000-sess-recovered.jsonl');
      writeFileSync(
        rolloutPath,
        JSON.stringify({
          kind: 'session_meta',
          schemaVersion: 3,
          meta: {
            id: 'sess-recovered',
            createdAt: 1766700000000,
            cwd: '/workspace',
            model: 'test-model',
            title: 'Recovered Session',
          },
        }) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      );
      const cachePath = join(sessionsRoot, '.session-header-index-v1.json');
      writeFileSync(
        cachePath,
        JSON.stringify({
          version: 1,
          files: {
            '1766700000-sess-recovered.jsonl': { line: null },
          },
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const scan = scanAndBackfillMissingSessions({ configRoot });
      assert.equal(scan.recovered, 1);
      assert.equal(modeBits(cachePath), 0o600);
    } finally {
      process.umask(previousUmask);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves pre-existing legacy settings.db permissions untouched while still tightening WAL sidecars', () => {
    const previousUmask = process.umask(0o022);
    const root = mkdtempSync(join(tmpdir(), 'klaus-host-legacy-perms-'));
    try {
      const configRoot = join(root, 'legacy-profile');
      mkdirSync(configRoot, { recursive: true, mode: 0o755 });
      const dbPath = settingsDbPath(configRoot);
      withSettingsTransaction(configRoot, db => {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('seed', '1');
      });
      chmodSync(dbPath, 0o644);
      withSettingsTransaction(configRoot, db => {
        db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('seed', '2');
        assert.equal(modeBits(dbPath), 0o644);
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = dbPath + suffix;
          if (existsSync(sidecar)) assert.equal(modeBits(sidecar), 0o600);
        }
      });
    } finally {
      process.umask(previousUmask);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
