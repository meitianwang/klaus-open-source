import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionArtifactPaths, recordArtifactPathsFromChatEvent, recordArtifactPathsFromHistory } from '../main/services/artifact-paths';
import { isSensitivePreviewPath, publishedFilePaths } from '../main/services/published-file-paths';
import { FILE_CITE_PREFIX } from '../contracts/file-citation';
import { FileService } from '../main/services/files';
import { WorkspaceStore } from '../main/services/workspaces';
import { BotsService } from '../main/services/bots';
import { mobileFixture } from './mobile-fixture';
import type { Json } from '../main/ipc/contract';

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeWorkspaceStore(configRoot: string): WorkspaceStore {
  return new WorkspaceStore({
    configRoot,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
}

test('publishedFilePaths admits explicit assistant markdown links and file-cite directives while blocking code and sensitive targets', async () => {
  const root = await makeTempDir('klaus-pub-files-');
  try {
    const configRoot = join(root, '.klaus');
    const homeDir = join(root, 'home');
    const externalDir = join(homeDir, 'Movies', 'video-studio', 'scripts');
    const sshDir = join(homeDir, '.ssh');
    const otherBotDir = join(configRoot, 'bots', 'bot-other');
    await mkdir(externalDir, { recursive: true });
    await mkdir(sshDir, { recursive: true });
    await mkdir(otherBotDir, { recursive: true });

    const scriptMd = join(externalDir, '2026-12-27-bot-heavy-use-workflow-script.md');
    const citeMd = join(externalDir, 'summary-report.md');
    const codeOnlyMd = join(externalDir, 'only-in-code.md');
    const envFile = join(externalDir, '.env');
    const sqliteFile = join(externalDir, 'state.sqlite3');
    const sshKey = join(sshDir, 'id_rsa');
    const otherBotMemory = join(otherBotDir, 'MEMORY.md');
    const configSqlite = join(configRoot, 'threads.sqlite3');

    await writeFile(scriptMd, '# Workflow Script\n');
    await writeFile(citeMd, '# Summary\n');
    await writeFile(codeOnlyMd, '# Code Only\n');
    await writeFile(envFile, 'SECRET=1\n');
    await writeFile(sqliteFile, 'sqlite-bytes');
    await writeFile(sshKey, 'PRIVATE KEY');
    await writeFile(otherBotMemory, '# Foreign Bot\n');
    await writeFile(configSqlite, 'db-bytes');

    const reply = [
      `Here is the script: [2026-12-27-bot-heavy-use-workflow-script.md](${scriptMd}:12)`,
      `And the summary: ${FILE_CITE_PREFIX}[Summary]{path="${citeMd}#L3"}`,
      `Tilde link: [tilde](~/Movies/video-studio/scripts/2026-12-27-bot-heavy-use-workflow-script.md)`,
      `Sensitive links must be dropped: [env](${envFile}) [db](${sqliteFile}) [key](${sshKey}) [other](${otherBotMemory}) [cfgdb](${configSqlite})`,
      '',
      '```markdown',
      `[code](${codeOnlyMd})`,
      '```',
      `Inline \`[inline](${codeOnlyMd})\` and \`${FILE_CITE_PREFIX}[Code]{path="${codeOnlyMd}"}\``,
    ].join('\n');

    const grants = publishedFilePaths(reply, { configRoot, homeDir });
    const reportedSet = new Set(grants.map(g => g.reported));

    assert.equal(reportedSet.has(scriptMd), true);
    assert.equal(reportedSet.has(citeMd), true);
    assert.equal(reportedSet.has(codeOnlyMd), false);
    assert.equal(reportedSet.has(envFile), false);
    assert.equal(reportedSet.has(sqliteFile), false);
    assert.equal(reportedSet.has(sshKey), false);
    assert.equal(reportedSet.has(otherBotMemory), false);
    assert.equal(reportedSet.has(configSqlite), false);

    assert.equal(isSensitivePreviewPath(envFile, await realpath(envFile)), true);
    assert.equal(isSensitivePreviewPath(sqliteFile, await realpath(sqliteFile)), true);
    assert.equal(isSensitivePreviewPath(sshKey, await realpath(sshKey)), true);
    assert.equal(isSensitivePreviewPath(otherBotMemory, await realpath(otherBotMemory), configRoot), true);
    assert.equal(isSensitivePreviewPath(scriptMd, await realpath(scriptMd), configRoot), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('FileService read-only preview admits Bot Worker files, cited markdown files, and cold-start hydration while strictly blocking escapes, sensitive files, and writes', async () => {
  const root = await makeTempDir('klaus-bot-preview-');
  try {
    const configRoot = join(root, '.klaus');
    const homeDir = join(root, 'home');
    const botADir = join(configRoot, 'bots', 'bot-alpha');
    const botBDir = join(configRoot, 'bots', 'bot-beta');
    const workerWorktree = join(configRoot, 'worktrees', 'wt-alpha');
    const externalStudioDir = join(homeDir, 'Movies', 'video-studio', 'scripts');
    const outsidePrivateDir = join(homeDir, 'Private');
    const sshDir = join(homeDir, '.ssh');

    await mkdir(botADir, { recursive: true });
    await mkdir(botBDir, { recursive: true });
    await mkdir(workerWorktree, { recursive: true });
    await mkdir(externalStudioDir, { recursive: true });
    await mkdir(outsidePrivateDir, { recursive: true });
    await mkdir(sshDir, { recursive: true });

    const botOwnMd = join(botADir, 'notes.md');
    const botBPrivateMd = join(botBDir, 'MEMORY.md');
    const workerMd = join(workerWorktree, 'delivery.md');
    const workerEnv = join(workerWorktree, '.env');
    const workerDb = join(workerWorktree, 'cache.sqlite3');
    const workerProducedExternal = join(externalStudioDir, 'worker-produced.md');
    const botCitedMd = join(externalStudioDir, '2026-12-27-bot-heavy-use-workflow-script.md');
    const siblingUnlinkedMd = join(externalStudioDir, 'sibling-secret.md');
    const swappableMd = join(externalStudioDir, 'swappable.md');
    const outsidePrivateMd = join(outsidePrivateDir, 'diary.md');
    const sshKey = join(sshDir, 'id_ed25519');
    const configDb = join(configRoot, 'threads.sqlite3');

    await writeFile(botOwnMd, '# Bot Own Notes\n');
    await writeFile(botBPrivateMd, '# Bot Beta Secret\n');
    await writeFile(workerMd, '# Worker Delivery\n');
    await writeFile(workerEnv, 'API_KEY=secret\n');
    await writeFile(workerDb, 'sqlite');
    await writeFile(workerProducedExternal, '# Worker External Output\n');
    await writeFile(botCitedMd, '# Heavy Use Script\nLine 2\n');
    await writeFile(siblingUnlinkedMd, '# Sibling Not Linked\n');
    await writeFile(swappableMd, '# Original Safe Doc\n');
    await writeFile(outsidePrivateMd, '# Private Diary\n');
    await writeFile(sshKey, 'PRIVATE KEY');
    await writeFile(configDb, 'sqlite-db');

    // Symlink inside Worker worktree pointing outside to private file.
    const escapingSymlink = join(workerWorktree, 'escape.md');
    await symlink(outsidePrivateMd, escapingSymlink);

    const workspaces = makeWorkspaceStore(configRoot);
    workspaces.bindSession('bot-alpha-home', { workdir: botADir });
    workspaces.bindSession('bot-beta-home', { workdir: botBDir });
    workspaces.bindSession('worker-alpha', { workdir: workerWorktree });

    const ledger = new SessionArtifactPaths({
      canonicalize: path => realpathSync(path),
      publishedImageRoot: join(configRoot, 'artifacts'),
      configRoot,
      homeDir,
    });
    // Worker touched an external file via tool call.
    ledger.record('worker-alpha', workerProducedExternal);

    // Live assistant stream in Bot Alpha cites swappableMd; botCitedMd is left for cold-start hydration.
    recordArtifactPathsFromChatEvent(ledger, {
      type: 'text_delta',
      sessionId: 'bot-alpha-home',
      messageId: 'm-live',
      text: `Draft: [swappable.md](${swappableMd})`,
    });
    recordArtifactPathsFromChatEvent(ledger, {
      type: 'message_complete',
      sessionId: 'bot-alpha-home',
      messageId: 'm-live',
    });

    let workerAlive = true;
    let hydratedCount = 0;
    const files = new FileService({
      workspaces,
      homeDir,
      push: () => {},
      openPath: async () => {},
      revealPath: () => {},
      trashPath: async () => {},
      openPreviewWindow: async () => {},
      requestSession: async () => ({}),
      watch: false,
      producedBySession: (path, id) => ledger.has(id, path),
      citedBySession: (path, id) => ledger.hasCited(id, path),
      associatedPreviewSessions: id => (id === 'bot-alpha-home' ? ['worker-alpha'] : []),
      prepareAssociatedSession: async id => (id === 'worker-alpha' ? workerAlive : false),
      hydratePreviewSession: async id => {
        if (id !== 'bot-alpha-home') return;
        hydratedCount++;
        recordArtifactPathsFromHistory(ledger, 'bot-alpha-home', {
          messages: [
            { role: 'user', text: `[user-tried](${outsidePrivateMd})` },
            {
              role: 'assistant',
              text: `Done: [2026-12-27-bot-heavy-use-workflow-script.md](${botCitedMd}) and [blocked](${botBPrivateMd})`,
            },
          ],
        });
      },
    });

    try {
      // 1. Bot own home file works normally and remains writable.
      const ownRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: botOwnMd }) as Record<string, unknown>;
      assert.equal(ownRes.error, undefined);
      assert.equal(ownRes.content, '# Bot Own Notes\n');
      assert.equal(ownRes.readonly, false);

      // 2. Worker worktree markdown is readable read-only from Bot home.
      const workerRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: workerMd }) as Record<string, unknown>;
      assert.equal(workerRes.error, undefined);
      assert.equal(workerRes.content, '# Worker Delivery\n');
      assert.equal(workerRes.readonly, true);

      // 3. Worker tool-produced external markdown is readable read-only from Bot home.
      const workerExtRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: workerProducedExternal }) as Record<string, unknown>;
      assert.equal(workerExtRes.error, undefined);
      assert.equal(workerExtRes.content, '# Worker External Output\n');
      assert.equal(workerExtRes.readonly, true);

      // 4. Cold-start assistant-cited markdown hydrates and succeeds (also via ~/ path).
      const citedRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: botCitedMd }) as Record<string, unknown>;
      assert.equal(citedRes.error, undefined);
      assert.equal(citedRes.content, '# Heavy Use Script\nLine 2\n');
      assert.equal(citedRes.readonly, true);
      assert.equal(hydratedCount, 1);

      const tildeRes = await files.readArtifact({
        sessionId: 'bot-alpha-home',
        filePath: '~/Movies/video-studio/scripts/2026-12-27-bot-heavy-use-workflow-script.md',
      }) as Record<string, unknown>;
      assert.equal(tildeRes.error, undefined);
      assert.equal(tildeRes.content, '# Heavy Use Script\nLine 2\n');

      // 5. Write MUST stay refused for Worker files and assistant-cited external files.
      const writeWorkerRes = await files.write({ sessionId: 'bot-alpha-home', filePath: workerMd, content: 'mutated' }) as Record<string, unknown>;
      assert.equal(writeWorkerRes.error, 'path outside preview scope');
      const writeCitedRes = await files.write({ sessionId: 'bot-alpha-home', filePath: botCitedMd, content: 'mutated' }) as Record<string, unknown>;
      assert.equal(writeCitedRes.error, 'path outside preview scope');

      // 6. Negative security cases: sibling file, user-linked file, traversal, symlink escape, sensitive files, foreign Bot.
      const siblingRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: siblingUnlinkedMd }) as Record<string, unknown>;
      assert.equal(siblingRes.error, 'path outside preview scope');

      const userMentionedRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: outsidePrivateMd }) as Record<string, unknown>;
      assert.equal(userMentionedRes.error, 'path outside preview scope');

      const traversalRes = await files.readArtifact({
        sessionId: 'bot-alpha-home',
        filePath: join(botADir, '..', 'bot-beta', 'MEMORY.md'),
      }) as Record<string, unknown>;
      assert.equal(traversalRes.error, 'path outside preview scope');

      const escapeSymlinkRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: escapingSymlink }) as Record<string, unknown>;
      assert.equal(escapeSymlinkRes.error, 'path outside preview scope');

      for (const blockedPath of [workerEnv, workerDb, sshKey, configDb, botBPrivateMd]) {
        const res = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: blockedPath }) as Record<string, unknown>;
        assert.equal(res.error, 'path outside preview scope', `expected sensitive path to be blocked: ${blockedPath}`);
      }

      // 7. Symlink swap AFTER citation must be caught on canonical realpath re-check.
      const beforeSwap = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: swappableMd }) as Record<string, unknown>;
      assert.equal(beforeSwap.content, '# Original Safe Doc\n');
      await unlink(swappableMd);
      await symlink(outsidePrivateMd, swappableMd);
      const afterSwap = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: swappableMd }) as Record<string, unknown>;
      assert.equal(afterSwap.error, 'path outside preview scope');

      // 8. Unrelated Bot Beta cannot preview Bot Alpha's Worker file or cited file.
      const betaWorkerRes = await files.readArtifact({ sessionId: 'bot-beta-home', filePath: workerMd }) as Record<string, unknown>;
      assert.equal(betaWorkerRes.error, 'path outside preview scope');
      const betaCitedRes = await files.readArtifact({ sessionId: 'bot-beta-home', filePath: botCitedMd }) as Record<string, unknown>;
      assert.equal(betaCitedRes.error, 'path outside preview scope');

      // 9. Deleting the Worker immediately revokes preview access to its files.
      workerAlive = false;
      const revokedRes = await files.readArtifact({ sessionId: 'bot-alpha-home', filePath: workerMd }) as Record<string, unknown>;
      assert.equal(revokedRes.error, 'path outside preview scope');
    } finally {
      files.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('MobileBridgeService file-preview serves Bot group room cited markdown and blocks out-of-scope paths', async () => {
  const root = await makeTempDir('klaus-mobile-bot-preview-');
  try {
    const configRoot = join(root, '.klaus');
    const externalDir = join(root, 'video-studio', 'scripts');
    await mkdir(configRoot, { recursive: true });
    await mkdir(externalDir, { recursive: true });

    const scriptMd = join(externalDir, '2026-12-27-bot-heavy-use-workflow-script.md');
    const unlinkedMd = join(externalDir, 'unlinked.md');
    await writeFile(scriptMd, '# Group Delivered Script\n');
    await writeFile(unlinkedMd, '# Unlinked\n');

    const workspaces = makeWorkspaceStore(configRoot);
    let nextId = 0;
    const bots = new BotsService({
      configRoot,
      sessions: {
        async newSession(options) {
          const id = `sess-${++nextId}`;
          const localWorkdir = typeof options?.localWorkdir === 'string' ? options.localWorkdir : configRoot;
          workspaces.bindSession(id, { workdir: localWorkdir });
          return { id };
        },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() {
          return { ok: true, route: 'turn', archived: false, overridesApplied: false };
        },
      },
    });

    const { bot } = await bots.create({ name: 'Writer Bot', role: 'Script assistant' });
    const { bot: reviewerBot } = await bots.create({ name: 'Reviewer Bot', role: 'Review assistant' });
    const createdGroup = await bots.createGroup({ name: 'Script Squad', botIds: [bot.id, reviewerBot.id] });
    const groupDetail = bots.getGroupRoom({ id: createdGroup.group.id });
    const memberSessionId = groupDetail.group.members[0]!.sessionId;

    // Persist a group room message containing a turn reply that links the external markdown file.
    const groupMessagesPath = join(configRoot, 'bot-groups', createdGroup.group.id, 'messages.json');
    await writeFile(groupMessagesPath, JSON.stringify([
      {
        id: 'gmsg-1',
        groupId: createdGroup.group.id,
        sequence: 1,
        rootSequence: 1,
        author: { kind: 'user' },
        text: 'Send me the script',
        createdAt: Date.now(),
        turns: [
          {
            turnId: 'turn-1',
            botId: bot.id,
            botName: bot.name,
            botTone: bot.tone,
            botGlyph: bot.glyph,
            sessionId: memberSessionId,
            status: 'done',
            text: `Here you go: [2026-12-27-bot-heavy-use-workflow-script.md](${scriptMd})`,
            createdThreadIds: [],
            round: 1,
            startedAt: Date.now(),
            finishedAt: Date.now(),
          },
        ],
      },
    ], null, 2));

    const ledger = new SessionArtifactPaths({
      canonicalize: path => realpathSync(path),
      publishedImageRoot: join(configRoot, 'artifacts'),
      configRoot,
    });
    const files = new FileService({
      workspaces,
      push: () => {},
      openPath: async () => {},
      revealPath: () => {},
      trashPath: async () => {},
      openPreviewWindow: async () => {},
      requestSession: async () => ({}),
      watch: false,
      producedBySession: (path, id) => ledger.has(id, path),
      citedBySession: (path, id) => ledger.hasCited(id, path),
      associatedPreviewSessions: id => bots.associatedPreviewSessions(id),
      hydratePreviewSession: async id => {
        for (const text of bots.groupReplyTextsForSession(id)) {
          ledger.recordPublishedFiles(id, text);
        }
      },
    });

    const fixture = await mobileFixture({
      isGroupMemberSession: id => bots.isGroupMemberSession(id),
    });
    await fixture.enable();
    fixture.intercept(async (channel, payload): Promise<Json | undefined> => {
      if (channel === 'artifacts:read') return files.readArtifact(payload);
      return undefined;
    });

    try {
      const okReply = await fixture.request(
        'POST',
        `/api/mobile/sessions/${encodeURIComponent(memberSessionId)}/file-preview`,
        { path: scriptMd },
      );
      assert.equal(okReply.status, 200);
      assert.equal((okReply.body as Record<string, unknown>).content, '# Group Delivered Script\n');
      assert.equal((okReply.body as Record<string, unknown>).readonly, true);

      const deniedReply = await fixture.request(
        'POST',
        `/api/mobile/sessions/${encodeURIComponent(memberSessionId)}/file-preview`,
        { path: unlinkedMd },
      );
      assert.equal(deniedReply.status, 403);
      assert.equal(((deniedReply.body as Record<string, unknown>).error as Record<string, unknown>)?.type, 'file_preview_unavailable');
      assert.equal(((deniedReply.body as Record<string, unknown>).error as Record<string, unknown>)?.message, 'path outside preview scope');
    } finally {
      await fixture.close();
      files.close();
      bots.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
