import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerInstructionsHandlers } from '../main/ipc/handlers/instructions';
import { InstructionsService } from '../main/services/instructions';
import { WorkspaceStore } from '../main/services/workspaces';
import {
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_FILE_CHARS,
  MAX_TOTAL_INSTRUCTION_CHARS,
} from '../contracts/instructions';
import { Harness } from './harness';

const h = new Harness();

async function createFixture() {
  const base = await mkdtemp(join(tmpdir(), 'klaus-instructions-test-'));
  const configRoot = join(base, 'config');
  const projectA = join(base, 'project-a');
  const projectB = join(base, 'project-b');
  const outside = join(base, 'outside');
  await Promise.all([
    mkdir(configRoot, { recursive: true }),
    mkdir(projectA, { recursive: true }),
    mkdir(projectB, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ]);

  const workspaces = new WorkspaceStore({
    configRoot,
    onSessionWorkdirChanged: () => {},
    push: () => {},
    pickDirectory: async () => null,
  });
  workspaces.projectsAdd({ path: projectA, label: 'Project A' });
  const changes: Array<{ scope: 'global' | 'project'; projectRoot?: string }> = [];
  const service = new InstructionsService({
    workspaces,
    onChanged: async (scope, projectRoot) => {
      changes.push({ scope, ...(projectRoot ? { projectRoot } : {}) });
    },
  });

  const registry = new ChannelRegistry();
  registerInstructionsHandlers(registry, {
    workspaces,
    onChanged: async (scope, projectRoot) => {
      changes.push({ scope, ...(projectRoot ? { projectRoot } : {}) });
    },
    instructions: service,
  });

  return {
    base,
    configRoot,
    projectA,
    projectB,
    outside,
    workspaces,
    service,
    registry,
    changes,
    cleanup: async () => {
      await service.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

process.exitCode = 1;
void (async () => {
  await h.test('global AGENTS.md read missing, create, update, and notify onChanged', async () => {
    const f = await createFixture();
    try {
      const initial = await f.service.get({ scope: 'global' });
      assert.equal(initial.ok, true);
      if (!initial.ok) return;
      assert.equal(initial.exists, false);
      assert.equal(initial.revision, null);
      assert.equal(initial.path, resolve(f.configRoot, 'AGENTS.md'));
      assert.equal(initial.content, '');
      assert.equal(initial.chars, 0);
      assert.equal(initial.limits.maxFileChars, MAX_INSTRUCTION_FILE_CHARS);
      assert.equal(initial.limits.maxTotalChars, MAX_TOTAL_INSTRUCTION_CHARS);

      const created = await f.service.set({
        scope: 'global',
        content: 'Use concise replies.\n',
        expectedRevision: null,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      assert.equal(created.exists, true);
      assert.equal(typeof created.revision, 'string');
      assert.equal(created.content, 'Use concise replies.\n');
      assert.equal(await readFile(join(f.configRoot, 'AGENTS.md'), 'utf8'), 'Use concise replies.\n');
      assert.deepEqual(f.changes, [{ scope: 'global' }]);

      const updated = await f.service.set({
        scope: 'global',
        content: '你好😀\n',
        expectedRevision: created.revision,
      });
      assert.equal(updated.ok, true);
      if (!updated.ok) return;
      // Unicode scalar values: '你' + '好' + '😀' = 3 chars (trimmed newline)
      assert.equal(updated.chars, 3);
      assert.equal(updated.bytes, Buffer.byteLength('你好😀\n', 'utf8'));
      assert.notEqual(updated.revision, created.revision);
      assert.equal(f.changes.length, 2);
    } finally {
      await f.cleanup();
    }
  });

  await h.test('project scope reads/writes registered project and counts global + sibling rules without expanding @import', async () => {
    const f = await createFixture();
    try {
      await writeFile(join(f.configRoot, 'AGENTS.md'), 'Global rule');
      await mkdir(join(f.configRoot, 'rules'), { recursive: true });
      await writeFile(join(f.configRoot, 'rules', 'always.md'), 'Always rule');
      await writeFile(
        join(f.configRoot, 'rules', 'conditional.md'),
        '---\npaths:\n  - "**/*.ts"\n---\nConditional rule body',
      );
      await mkdir(join(f.projectA, '.klaus', 'rules'), { recursive: true });
      await writeFile(join(f.projectA, '.klaus', 'AGENTS.md'), 'Dotdir rule');
      await writeFile(join(f.projectA, 'AGENTS.local.md'), 'Local rule');
      await writeFile(join(f.projectA, '.klaus', 'rules', 'proj.md'), 'Project rule');

      const importedSecret = join(f.outside, 'secret.md');
      await writeFile(importedSecret, 'TOP SECRET SHOULD NEVER BE READ OR COUNTED');

      const saved = await f.service.set({
        scope: 'project',
        projectRoot: f.projectA,
        content: `@${importedSecret}\nProject body`,
        expectedRevision: null,
      });
      assert.equal(saved.ok, true);
      if (!saved.ok) return;

      const labels = saved.otherEntries.map(entry => entry.label).sort();
      assert.deepEqual(labels, [
        '.klaus/AGENTS.md',
        '.klaus/rules/proj.md',
        'AGENTS.local.md',
        'AGENTS.md',
        'rules/always.md',
      ]);
      // Conditional rule with paths: frontmatter is excluded from eager budget.
      assert.ok(!labels.includes('rules/conditional.md'));
      // @import content is NOT expanded; literal chars only.
      assert.equal(saved.chars, [...`@${importedSecret}\nProject body`].length);
      // Sibling metadata never contains body text.
      assert.ok(!JSON.stringify(saved.otherEntries).includes('TOP SECRET'));
    } finally {
      await f.cleanup();
    }
  });

  await h.test('reports KLAUS.md fallback when AGENTS.md is missing or blank', async () => {
    const f = await createFixture();
    try {
      await writeFile(join(f.configRoot, 'KLAUS.md'), 'Fallback body');
      const snap = await f.service.get({ scope: 'global' });
      assert.equal(snap.ok, true);
      if (!snap.ok) return;
      assert.equal(snap.exists, false);
      assert.equal(snap.fallback?.fileName, 'KLAUS.md');
      assert.equal(snap.fallback?.chars, 'Fallback body'.length);
    } finally {
      await f.cleanup();
    }
  });

  await h.test('detects external concurrent creation, modification, and deletion without overwriting', async () => {
    const f = await createFixture();
    try {
      // Concurrent create when client expected null (new file)
      await writeFile(join(f.configRoot, 'AGENTS.md'), 'External create');
      const createConflict = await f.service.set({
        scope: 'global',
        content: 'My new draft',
        expectedRevision: null,
      });
      assert.equal(createConflict.ok, false);
      if (createConflict.ok) return;
      assert.equal(createConflict.code, 'CONFLICT');
      assert.equal(createConflict.current?.content, 'External create');
      assert.equal(await readFile(join(f.configRoot, 'AGENTS.md'), 'utf8'), 'External create');

      // Concurrent modify after read
      const loaded = await f.service.get({ scope: 'global' });
      assert.equal(loaded.ok, true);
      if (!loaded.ok) return;
      await writeFile(join(f.configRoot, 'AGENTS.md'), 'External edit');
      const editConflict = await f.service.set({
        scope: 'global',
        content: 'Stale draft',
        expectedRevision: loaded.revision,
      });
      assert.equal(editConflict.ok, false);
      if (editConflict.ok) return;
      assert.equal(editConflict.code, 'CONFLICT');
      assert.equal(editConflict.current?.content, 'External edit');
      assert.equal(await readFile(join(f.configRoot, 'AGENTS.md'), 'utf8'), 'External edit');

      // Concurrent deletion after read
      const loaded2 = await f.service.get({ scope: 'global' });
      assert.equal(loaded2.ok, true);
      if (!loaded2.ok) return;
      await rm(join(f.configRoot, 'AGENTS.md'));
      const deleteConflict = await f.service.set({
        scope: 'global',
        content: 'Draft after delete',
        expectedRevision: loaded2.revision,
      });
      assert.equal(deleteConflict.ok, false);
      if (deleteConflict.ok) return;
      assert.equal(deleteConflict.code, 'CONFLICT');
      assert.equal(deleteConflict.current?.exists, false);
      assert.equal(deleteConflict.current?.revision, null);
    } finally {
      await f.cleanup();
    }
  });

  await h.test('rejects unregistered project, remote path, direct filePath override, null bytes, and symlink escapes', async () => {
    const f = await createFixture();
    try {
      const unregistered = await f.service.get({ scope: 'project', projectRoot: f.projectB });
      assert.equal(unregistered.ok, false);
      if (!unregistered.ok) assert.equal(unregistered.code, 'UNKNOWN_PROJECT');

      const remote = await f.service.get({ scope: 'project', projectRoot: 'ssh://host/repo' });
      assert.equal(remote.ok, false);
      if (!remote.ok) assert.equal(remote.code, 'INVALID_SCOPE');

      const direct = await f.service.get({ scope: 'global', filePath: join(f.outside, 'AGENTS.md') });
      assert.equal(direct.ok, false);
      if (!direct.ok) assert.equal(direct.code, 'INVALID_SCOPE');

      const nul = await f.service.get({ scope: 'project', projectRoot: `${f.projectA}\0bad` });
      assert.equal(nul.ok, false);
      if (!nul.ok) assert.equal(nul.code, 'INVALID_SCOPE');

      const escapeTarget = join(f.outside, 'AGENTS.md');
      await writeFile(escapeTarget, 'Outside secret');
      await symlink(escapeTarget, join(f.projectA, 'AGENTS.md'));

      const readEscape = await f.service.get({ scope: 'project', projectRoot: f.projectA });
      assert.equal(readEscape.ok, false);
      if (!readEscape.ok) assert.equal(readEscape.code, 'PATH_ESCAPE');

      const writeEscape = await f.service.set({
        scope: 'project',
        projectRoot: f.projectA,
        content: 'Overwrite attempt',
        expectedRevision: null,
      });
      assert.equal(writeEscape.ok, false);
      if (!writeEscape.ok) assert.equal(writeEscape.code, 'PATH_ESCAPE');
      assert.equal(await readFile(escapeTarget, 'utf8'), 'Outside secret');
    } finally {
      await f.cleanup();
    }
  });

  await h.test('rejects directory targets, invalid UTF-8, and oversized writes', async () => {
    const f = await createFixture();
    try {
      await mkdir(join(f.configRoot, 'AGENTS.md'));
      const dirRead = await f.service.get({ scope: 'global' });
      assert.equal(dirRead.ok, false);
      if (!dirRead.ok) assert.equal(dirRead.code, 'NOT_A_FILE');
      await rm(join(f.configRoot, 'AGENTS.md'), { recursive: true });

      await writeFile(join(f.configRoot, 'AGENTS.md'), Buffer.from([0xff, 0xfe, 0x61]));
      const badUtf8 = await f.service.get({ scope: 'global' });
      assert.equal(badUtf8.ok, false);
      if (!badUtf8.ok) assert.equal(badUtf8.code, 'INVALID_UTF8');

      const huge = await f.service.set({
        scope: 'global',
        content: 'x'.repeat(MAX_INSTRUCTION_FILE_BYTES + 1),
        expectedRevision: null,
      });
      assert.equal(huge.ok, false);
      if (!huge.ok) assert.equal(huge.code, 'TOO_LARGE');
    } finally {
      await f.cleanup();
    }
  });

  await h.test('IPC handlers expose settings:instructions:get and settings:instructions:set', async () => {
    const f = await createFixture();
    try {
      assert.ok(f.registry.channels().includes('settings:instructions:get'));
      assert.ok(f.registry.channels().includes('settings:instructions:set'));
    } finally {
      await f.cleanup();
    }
  });

  process.exitCode = await h.finish(join(__dirname, 'instructions-result.json'), 'instructions');
})();
