import { kvSet } from '../main/services/settings';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionArtifactPaths } from '../main/services/artifact-paths';
import { BotsService } from '../main/services/bots';
import { MediaFiles } from '../main/services/media-files';
import { createConversationMediaLifecycle, createConversationMediaScope } from '../main/services/media-scope';
import { localScratchDir } from '../main/services/session-init';
import { mobileMediaPreview } from '../main/services/mobile/previews';
import { mobileFixture } from './mobile-fixture';
import { sessionVisualizationsDir } from '../main/services/visualizations';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerFileHandlers } from '../main/ipc/handlers/files';
import { WorkspaceStore } from '../main/services/workspaces';
import { PNG_FIXTURE_BASE64 } from './fixtures/media';
import { fileAlias } from './file-alias-fixture';
import { assert, assertEqual, Harness } from './harness';

const h = new Harness(), roots: string[] = [];
const owner = 'visualization-owner';

async function fixture(prepareSessionMedia = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-media-scope-'))); roots.push(root);
  const workspace = join(root, 'workspace'); await mkdir(workspace);
  const visDir = sessionVisualizationsDir(root, owner); await mkdir(visDir, { recursive: true });
  const file = join(visDir, 'dream-settings-memory-model.png');
  const bytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64'); await writeFile(file, bytes);
  const produced = new Set<string>();
  const scope = createConversationMediaScope({
    configRoot: root,
    prepareSessionMedia: async () => prepareSessionMedia,
    resolveSessionDirectory: () => workspace,
    extraRoots: () => [],
    producedBySession: (path, sessionId) => sessionId === owner && produced.has(path),
  });
  const media = new MediaFiles(scope);
  const url = (path: string, sessionId = owner) => `klaus-media://localhost/${Buffer.from(path).toString('base64url')}?s=${sessionId}`;
  return { root, workspace, file, bytes, produced, scope, media, url };
}

h.test('the production media scope serves a Markdown image from the owning visualization directory', async () => {
  const f = await fixture();
  try {
    // No tool result or publication ledger entry: the directory itself is the
    // declared authority, exactly as it is for an inline visualization page.
    const response = await f.media.respond(new Request(f.url(f.file)));
    assertEqual(response.status, 200, 'the owning chat reads the actual image bytes');
    assert(Buffer.from(await response.arrayBuffer()).equals(f.bytes), 'the served bytes match the source image');
  } finally { f.media.close(); }
});

h.test('visualization scope rejects another chat, foreign files and symlink escapes', async () => {
  const f = await fixture();
  const otherVis = sessionVisualizationsDir(f.root, 'other-chat'); await mkdir(otherVis);
  const foreign = join(otherVis, 'foreign.png'); await writeFile(foreign, f.bytes);
  await mkdir(join(f.root, 'outside'));
  const secret = join(f.root, 'outside', 'secret.png'); await writeFile(secret, f.bytes);
  const escape = fileAlias(secret, join(sessionVisualizationsDir(f.root, owner), 'escape.png'));
  try {
    assertEqual((await f.media.respond(new Request(f.url(f.file, 'other-chat')))).status, 403, 'another chat cannot read this image');
    assertEqual((await f.media.respond(new Request(f.url(foreign)))).status, 403, 'the owning chat cannot read another chat directory');
    assertEqual((await f.media.respond(new Request(f.url(escape)))).status, 403, 'a symlink cannot escape the visualization directory');
  } finally { f.media.close(); }
});

h.test('an unprepared conversation cannot reopen visualization media scope', async () => {
  const f = await fixture(false);
  try { assertEqual((await f.media.respond(new Request(f.url(f.file)))).status, 403, 'deleted or private history grants no media access'); }
  finally { f.media.close(); }
});

h.test('file preview and the media protocol serve the same visualization image authority', async () => {
  const f = await fixture();
  const workspaces = new WorkspaceStore({ configRoot: f.root, push: () => {}, onSessionWorkdirChanged: () => {}, pickDirectory: async () => null });
  const files = registerFileHandlers(new ChannelRegistry(), {
    workspaces, push: () => {}, openPath: async () => {}, revealPath: async () => {}, trashPath: async () => {},
    openPreviewWindow: async () => {}, requestSession: async () => ({}),
    mediaScope: f.scope, toFileUrl: (path, sessionId) => f.media.grant(path, sessionId),
  });
  try {
    const preview = await files.artifactFileUrl({ sessionId: owner, filePath: f.file }) as { ok?: boolean; url?: string; error?: string };
    assert(preview.ok && preview.url, `file preview accepts the same path: ${preview.error || 'no URL'}`);
    const response = await f.media.respond(new Request(preview.url!));
    assertEqual(response.status, 200, 'the file-preview grant reads through the media protocol');
    assert(Buffer.from(await response.arrayBuffer()).equals(f.bytes), 'both surfaces return the original bytes');
    const foreign = await files.artifactFileUrl({ sessionId: 'other-chat', filePath: f.file }) as { ok?: boolean; error?: string };
    assert(!foreign.ok, 'file preview retains the media protocol cross-chat refusal');
  } finally { files.close(); f.media.close(); }
});

h.test('draft media uses registered roots without preparing a conversation', async () => {
  const f = await fixture(), project = join(f.root, 'project'), second = join(f.root, 'second');
  try {
    await mkdir(project); await mkdir(second);
    const workspaces = new WorkspaceStore({ configRoot: f.root, push: () => {}, onSessionWorkdirChanged: () => {}, pickDirectory: async () => null });
    workspaces.projectsAdd({ path: project });
    kvSet('workspace.groups', JSON.stringify([{ id: 'group', roots: [project, second] }]), f.root);
    const scope = createConversationMediaScope({ configRoot: f.root,
      prepareSessionMedia: async () => { throw new Error('Draft must not prepare a conversation'); },
      resolveSessionDirectory: id => workspaces.resolveSessionDirectory(id), extraRoots: id => workspaces.extraRoots(id),
      producedBySession: () => false,
    });
    assertEqual(await scope(join(project, 'image.png'), `__draft_project__:${project}`), true, 'project media');
    assertEqual(await scope(join(second, 'image.png'), '__draft_workspace__:group'), true, 'secondary root');
    assertEqual(await scope(join(project, 'image.png'), `__draft_project__:${f.root}`), false, 'unregistered project');
    assertEqual(await scope(join(project, 'image.png'), '__draft_workspace__:unknown'), false, 'unknown group');
  } finally { f.media.close(); }
});

h.test('Bot coordinator chats and group rooms serve associated Worker media across desktop and mobile without widening arbitrary local access', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-bot-worker-media-'))); roots.push(root);
  const bytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  const workerWorktree = join(root, 'worktrees', 'wt-worker-1');
  const workerDistDir = join(workerWorktree, 'apps', 'desktop', 'dist', 'bot-empty-home-logs');
  await mkdir(workerDistDir, { recursive: true });
  const workerShot = join(workerDistDir, 'dom-verify-chats-panel.png');
  await writeFile(workerShot, bytes);

  const workerVisDir = sessionVisualizationsDir(root, 'worker-1');
  await mkdir(workerVisDir, { recursive: true });
  const workerVisShot = join(workerVisDir, 'summary-chart.png');
  await writeFile(workerVisShot, bytes);

  const externalProducedShot = join(root, 'external-produced', 'probe.png');
  await mkdir(join(root, 'external-produced'), { recursive: true });
  await writeFile(externalProducedShot, bytes);

  const unrelatedWorktree = join(root, 'worktrees', 'wt-unrelated');
  await mkdir(unrelatedWorktree, { recursive: true });
  const unrelatedShot = join(unrelatedWorktree, 'foreign-chat.png');
  await writeFile(unrelatedShot, bytes);

  const secretFile = join(root, 'private-secrets', 'secret.png');
  await mkdir(join(root, 'private-secrets'), { recursive: true });
  await writeFile(secretFile, bytes);
  const symlinkEscape = fileAlias(secretFile, join(workerWorktree, 'escape-secret.png'));

  const liveSessions = new Set<string>(['worker-1', 'worker-2', 'unrelated-chat']);
  let seq = 0;
  const workspaces = new WorkspaceStore({
    configRoot: root,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  workspaces.bindSession('worker-1', { workdir: workerWorktree });
  const siblingWorktree = join(root, 'worktrees', 'wt-worker-2');
  await mkdir(siblingWorktree, { recursive: true });
  const siblingShot = join(siblingWorktree, 'sibling.png');
  await writeFile(siblingShot, bytes);
  workspaces.bindSession('worker-2', { workdir: siblingWorktree });
  workspaces.bindSession('unrelated-chat', { workdir: unrelatedWorktree });

  const makeBots = () => new BotsService({
    configRoot: root,
    sessions: {
      async newSession(options) {
        const id = `bot-coord-${++seq}`;
        liveSessions.add(id);
        if (options.localWorkdir) workspaces.bindSession(id, { workdir: options.localWorkdir });
        return { id };
      },
      async rename() { return null; },
      async retireSession(id) { liveSessions.delete(id); return null; },
      async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
    },
    bindSessionWorkdir(id: string, dir: string) { workspaces.bindSession(id, { workdir: dir }); },
  });

  let bots = makeBots();
  const createdDev = await bots.create({ name: 'Dev Bot', tagline: 'Frontend verification' });
  const devHome = (await bots.ensureHomeSession(createdDev.bot.id)).sessionId;
  const createdPeer = await bots.create({ name: 'Review Bot', tagline: 'UI review' });
  await bots.ensureHomeSession(createdPeer.bot.id);
  const createdOther = await bots.create({ name: 'Unrelated Bot', tagline: 'Separate domain' });
  const otherHome = (await bots.ensureHomeSession(createdOther.bot.id)).sessionId;

  bots.recordDispatchedThread(createdDev.bot.id, {
    callerSessionId: devHome,
    threadId: 'worker-1',
    title: 'DOM verify chats panel',
    workdir: workerWorktree,
    prompt: 'Run headless verification',
  });
  bots.recordDispatchedThread(createdDev.bot.id, {
    callerSessionId: devHome,
    threadId: 'worker-2',
    title: 'Second task',
    workdir: siblingWorktree,
    prompt: 'Run second check',
  });
  // Unverified item links supplied via board management must never widen media scope.
  bots.upsertItem({
    botId: createdDev.bot.id,
    title: 'Injected link attempt',
    status: 'active',
    linkedSessionIds: ['unrelated-chat'],
  });

  const groupCreated = await bots.createGroup({
    name: 'Product Squad',
    botIds: [createdDev.bot.id, createdPeer.bot.id],
  });
  const room = bots.getGroupRoom({ id: groupCreated.group.id });
  const devGroupSession = room.group.members.find(m => m.botId === createdDev.bot.id)?.sessionId ?? '';
  const peerGroupSession = room.group.members.find(m => m.botId === createdPeer.bot.id)?.sessionId ?? '';
  assert(Boolean(devGroupSession && peerGroupSession), 'group member sessions are registered');

  // Simulate cold restart where in-memory maps are empty and only persisted Bot files remain.
  bots = makeBots();

  const producedByWorker = new Set<string>([await realpath(externalProducedShot)]);
  const scope = createConversationMediaScope({
    configRoot: root,
    prepareSessionMedia: async id => liveSessions.has(id),
    resolveSessionDirectory: id => workspaces.resolveSessionDirectory(id),
    extraRoots: id => workspaces.extraRoots(id),
    producedBySession: (path, id) => id === 'worker-1' && producedByWorker.has(path),
    associatedSessions: id => bots.associatedMediaSessions(id),
  });
  const media = new MediaFiles(scope);
  const lifecycle = createConversationMediaLifecycle(media, {
    dependentSessions: id => bots.coordinatorSessionsForAssociatedMedia(id),
  });
  const files = registerFileHandlers(new ChannelRegistry(), {
    workspaces, push: () => {}, openPath: async () => {}, revealPath: async () => {}, trashPath: async () => {},
    openPreviewWindow: async () => {}, requestSession: async () => ({}),
    mediaScope: scope, toFileUrl: (path, sessionId) => media.grant(path, sessionId),
  });
  const mediaUrl = (path: string, sessionId: string) =>
    `klaus-media://localhost/${Buffer.from(path).toString('base64url')}?s=${encodeURIComponent(sessionId)}`;

  try {
    // 1. Primary Bot chat renders Worker worktree screenshots, Worker visualizations, and Worker artifact ledger paths.
    const homeWorktreeResp = await media.respond(new Request(mediaUrl(workerShot, devHome)));
    assertEqual(homeWorktreeResp.status, 200, 'Bot home chat reads its dispatched Worker worktree screenshot');
    assert(Buffer.from(await homeWorktreeResp.arrayBuffer()).equals(bytes), 'Bot home chat receives exact screenshot bytes');

    assertEqual((await media.respond(new Request(mediaUrl(workerVisShot, devHome)))).status, 200, 'Bot home chat reads Worker visualization image');
    assertEqual((await media.respond(new Request(mediaUrl(externalProducedShot, devHome)))).status, 200, 'Bot home chat reads exact file produced in Worker ledger');

    // File preview and mobile bridge share the exact same authorization.
    const previewGrant = await files.artifactFileUrl({ sessionId: devHome, filePath: workerShot }) as { ok?: boolean; url?: string; error?: string };
    assert(previewGrant.ok && previewGrant.url, `Bot file preview accepts Worker screenshot: ${previewGrant.error || 'missing URL'}`);
    assertEqual((await media.respond(new Request(previewGrant.url!))).status, 200, 'minted capability URL serves bytes');

    const mobileHome = await mobileMediaPreview(media, devHome, workerShot, new AbortController().signal);
    assertEqual(mobileHome.mimeType, 'image/png', 'mobile bridge serves Worker screenshot to Bot home chat');
    assertEqual(mobileHome.data, PNG_FIXTURE_BASE64, 'mobile bridge returns exact base64 image payload');

    // 2. Multi-Bot group room member turns (both dispatcher Bot and peer Bot in the same group) can render Worker screenshots.
    assertEqual((await media.respond(new Request(mediaUrl(workerShot, devGroupSession)))).status, 200, 'group dispatcher member turn reads Worker screenshot');
    assertEqual((await media.respond(new Request(mediaUrl(workerShot, peerGroupSession)))).status, 200, 'peer member turn in same group reads Worker screenshot');
    const mobileGroup = await mobileMediaPreview(media, peerGroupSession, workerShot, new AbortController().signal);
    assertEqual(mobileGroup.data, PNG_FIXTURE_BASE64, 'mobile bridge serves Worker screenshot in Bot group room');

    // 3. Security boundaries remain intact against arbitrary local paths, foreign sessions, other Bots, symlink escapes, and lateral Worker reads.
    assertEqual((await media.respond(new Request(mediaUrl(secretFile, devHome)))).status, 403, 'arbitrary outside file stays blocked');
    assertEqual((await media.respond(new Request(mediaUrl(unrelatedShot, devHome)))).status, 403, 'unrelated non-dispatched chat worktree stays blocked even if linked on an item');
    assertEqual((await media.respond(new Request(mediaUrl(workerShot, otherHome)))).status, 403, 'an unrelated Bot cannot read another Bot Worker screenshot');
    assertEqual((await media.respond(new Request(mediaUrl(symlinkEscape, devHome)))).status, 403, 'symlink inside Worker worktree cannot escape to outside secret');
    assertEqual((await media.respond(new Request(mediaUrl(siblingShot, 'worker-1')))).status, 403, 'Workers do not inherit sibling Worker directories');

    const deniedFilePreview = await files.artifactFileUrl({ sessionId: devHome, filePath: secretFile }) as { ok?: boolean };
    assert(!deniedFilePreview.ok, 'file preview refuses arbitrary local files in Bot chat');

    let mobileRejected = false;
    try {
      await mobileMediaPreview(media, devHome, secretFile, new AbortController().signal);
    } catch (err) {
      mobileRejected = String((err as { code?: string }).code ?? err).includes('media_unavailable');
    }
    assert(mobileRejected, 'mobile bridge refuses arbitrary local files in Bot chat');

    // 4. Deleting the Worker conversation immediately revokes capability URLs minted under the coordinator Bot chat.
    liveSessions.delete('worker-1');
    lifecycle.onSessionDeleted('worker-1');
    assertEqual((await media.respond(new Request(previewGrant.url!))).status, 404, 'minted Bot capability token is purged when Worker is deleted');
    assertEqual((await media.respond(new Request(mediaUrl(workerShot, devHome)))).status, 403, 'deleted Worker worktree is no longer readable from Bot chat');
  } finally {
    files.close();
    media.close();
  }
});

h.test('MobileBridgeService allows read-only media previews for catalog-hidden Bot group member turns without exposing mutation endpoints', async () => {
  const bytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  let customMedia: MediaFiles | undefined;
  const fixture = await mobileFixture({
    catalogRow: async sessionId => (sessionId === 's1' ? { id: 's1', title: 'One' } : null),
    isGroupMemberSession: sessionId => sessionId === 'group-member-1',
    mediaPreview: (sessionId, path, signal, range) => mobileMediaPreview(customMedia!, sessionId, path, signal, range),
  });
  try {
    const workerShot = join(fixture.root, 'worker-shot.png');
    await writeFile(workerShot, bytes);
    customMedia = new MediaFiles(async (path, sessionId) => sessionId === 'group-member-1' && path === workerShot);
    await fixture.enable();

    const preview = await fixture.request('POST', '/api/mobile/sessions/group-member-1/media', { path: workerShot });
    assertEqual(preview.status, 200, 'mobile HTTP route serves media preview for active group member turn');
    assertEqual(preview.body.data, PNG_FIXTURE_BASE64, 'mobile HTTP route returns PNG bytes');

    const blockedMutation = await fixture.request('POST', '/api/mobile/sessions/group-member-1/messages', { text: 'hi' });
    assertEqual(blockedMutation.status, 404, 'mutating endpoints stay blocked for catalog-hidden group member sessions');

    const unknownHidden = await fixture.request('POST', '/api/mobile/sessions/unknown-hidden/media', { path: workerShot });
    assertEqual(unknownHidden.status, 404, 'non-member hidden sessions still fail session lookup');
  } finally {
    customMedia?.close();
    await fixture.close();
  }
});

h.test('shared media pool serves pooled images across local, deleted-workdir, SSH, and mobile boundaries without widening access', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-shared-pool-boundary-')));
  roots.push(root);
  const mediaDir = join(root, 'media');
  await mkdir(mediaDir, { recursive: true });
  const bytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  const pooledPng = join(mediaDir, 'deadbeef01234567.png');
  await writeFile(pooledPng, bytes);
  const nonMediaInPool = join(mediaDir, 'notes.json');
  await writeFile(nonMediaInPool, '{"secret":true}');
  await mkdir(join(root, 'outside'));
  const outsideSecret = join(root, 'outside', 'outside-secret.png');
  await writeFile(outsideSecret, bytes);
  const symlinkEscape = fileAlias(outsideSecret, join(mediaDir, 'escape-link.png'));

  const workspaces = new WorkspaceStore({
    configRoot: root,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  const missingWorkdir = join(root, 'deleted-custom-dir');
  await mkdir(missingWorkdir, { recursive: true });
  workspaces.bindSession('deleted-workdir-session', { workdir: missingWorkdir });
  await rm(missingWorkdir, { recursive: true, force: true });
  workspaces.bindSession('ssh-session', { workdir: 'ssh://fixture@example.test/srv/app' });

  const scope = createConversationMediaScope({
    configRoot: root,
    prepareSessionMedia: async () => true,
    resolveSessionDirectory: id => workspaces.resolveSessionDirectory(id),
    extraRoots: id => workspaces.extraRoots(id),
    producedBySession: () => false,
  });
  const media = new MediaFiles(scope);
  let sshTouched = false;
  const sshFiles = {
    listDir: async () => { sshTouched = true; throw new Error('unexpected ssh listDir'); },
    stat: async () => { sshTouched = true; throw new Error('unexpected ssh stat'); },
    read: async () => { sshTouched = true; throw new Error('unexpected ssh read'); },
  } as unknown as import('../main/services/ssh-files').SshFileService;
  const files = registerFileHandlers(new ChannelRegistry(), {
    workspaces,
    push: () => {},
    openPath: async () => {},
    revealPath: async () => {},
    trashPath: async () => {},
    openPreviewWindow: async () => {},
    requestSession: async () => ({}),
    mediaScope: scope,
    toFileUrl: (path, sessionId) => media.grant(path, sessionId),
    sshOwner: () => 1,
    sshFiles,
  });

  try {
    // 1. Deleted-workdir historical conversation still previews its pooled image (Remote Desktop artifacts:file-url).
    const deletedGrant = await files.artifactFileUrl({ sessionId: 'deleted-workdir-session', filePath: pooledPng }) as { ok?: boolean; url?: string; error?: string };
    assert(deletedGrant.ok && deletedGrant.url, `deleted-workdir session previews pooled image: ${deletedGrant.error || 'missing URL'}`);
    assertEqual((await media.respond(new Request(deletedGrant.url!))).status, 200, 'deleted-workdir grant serves exact image bytes');

    // 2. SSH-bound conversation serves local pooled image directly without routing over SSH.
    const sshGrant = await files.artifactFileUrl({ sessionId: 'ssh-session', filePath: pooledPng }) as { ok?: boolean; url?: string; error?: string };
    assert(sshGrant.ok && sshGrant.url, `SSH session previews local pooled image: ${sshGrant.error || 'missing URL'}`);
    assertEqual(sshTouched, false, 'local pooled image never touches SSH transport');
    assertEqual((await media.respond(new Request(sshGrant.url!))).status, 200, 'SSH grant serves exact image bytes');

    // 3. Mobile preview serves pooled image for historical sessions cleanly.
    const mobile = await mobileMediaPreview(media, 'deleted-workdir-session', pooledPng, new AbortController().signal);
    assertEqual(mobile.mimeType, 'image/png', 'mobile preview detects pooled PNG MIME');
    assertEqual(mobile.data, PNG_FIXTURE_BASE64, 'mobile preview returns exact PNG payload');

    // 4. Security boundaries: symlink escape, non-media extension, outside file, and draft scope stay blocked.
    const symlinkDenied = await files.artifactFileUrl({ sessionId: 'deleted-workdir-session', filePath: symlinkEscape }) as { ok?: boolean };
    assert(!symlinkDenied.ok, 'symlink escape inside media pool is refused');
    assertEqual((await media.respond(new Request(`klaus-media://localhost/${Buffer.from(symlinkEscape).toString('base64url')}?s=deleted-workdir-session`))).status, 403, 'media protocol rejects symlink escape in pool');

    const expectRefused = async (sessionId: string, filePath: string, label: string) => {
      try {
        const res = await files.artifactFileUrl({ sessionId, filePath }) as { ok?: boolean };
        assert(!res.ok, label);
      } catch {
        // Refusing via IpcHandlerError (e.g. WORKDIR_MISSING for non-pool files) is also a hard denial.
      }
    };
    await expectRefused('deleted-workdir-session', nonMediaInPool, 'non-media file inside media pool is refused');
    await expectRefused('deleted-workdir-session', outsideSecret, 'file outside media pool stays refused when workdir is missing');
    await expectRefused(`__draft_project__:${root}`, pooledPng, 'draft workspace scope cannot read shared media pool');
  } finally {
    files.close();
    media.close();
  }
});

h.test('SSH conversations preview own localScratchDir media (.png, .mp4, .mp3, .wav) and onPublished ledger entries locally without widening scope', async () => {
  // Keep configRoot un-canonicalized on macOS (/var/folders -> /private/var/folders)
  // to exercise realpath normalization across both FileService and MediaFiles.
  const root = await mkdtemp(join(tmpdir(), 'klaus-ssh-scratch-scope-'));
  roots.push(root);
  const pngBytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]);
  const mp3Bytes = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(24)]);
  const wavBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);

  const ownScratch = localScratchDir('ssh-owner', root);
  const foreignScratch = localScratchDir('ssh-foreign', root);
  const unpreparedScratch = localScratchDir('ssh-unprepared', root);
  const outsideDir = join(root, 'outside');
  await mkdir(outsideDir, { recursive: true });

  const ownPng = join(ownScratch, 'render.png');
  const ownMp4 = join(ownScratch, 'clip.mp4');
  const ownMp3 = join(ownScratch, 'speech.mp3');
  const ownWav = join(ownScratch, 'music.wav');
  const ownJson = join(ownScratch, 'notes.json');
  const foreignPng = join(foreignScratch, 'foreign.png');
  const unpreparedPng = join(unpreparedScratch, 'unprepared.png');
  const outsidePng = join(outsideDir, 'outside.png');
  const publishedPng = join(outsideDir, 'published-by-ledger.png');

  await writeFile(ownPng, pngBytes);
  await writeFile(ownMp4, mp4Bytes);
  await writeFile(ownMp3, mp3Bytes);
  await writeFile(ownWav, wavBytes);
  await writeFile(ownJson, '{"secret":true}');
  await writeFile(foreignPng, pngBytes);
  await writeFile(unpreparedPng, pngBytes);
  await writeFile(outsidePng, pngBytes);
  await writeFile(publishedPng, pngBytes);
  const escapeLink = fileAlias(outsidePng, join(ownScratch, 'escape.png'));

  const workspaces = new WorkspaceStore({
    configRoot: root,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  workspaces.bindSession('ssh-owner', { workdir: 'ssh://fixture@example.test/srv/app' });
  workspaces.bindSession('ssh-foreign', { workdir: 'ssh://fixture@example.test/srv/foreign' });
  workspaces.bindSession('ssh-unprepared', { workdir: 'ssh://fixture@example.test/srv/unprepared' });

  const artifactPaths = new SessionArtifactPaths({ canonicalize: path => realpathSync(path) });
  // Simulate runtime.ts wiring `onPublished: (id, paths) => artifactPaths.recordMany(id, paths)`.
  artifactPaths.recordMany('ssh-owner', [publishedPng]);

  const scope = createConversationMediaScope({
    configRoot: root,
    prepareSessionMedia: async id => id !== 'ssh-unprepared',
    resolveSessionDirectory: id => workspaces.resolveSessionDirectory(id),
    extraRoots: id => workspaces.extraRoots(id),
    producedBySession: (path, id) => artifactPaths.has(id, path),
  });
  const media = new MediaFiles(scope);
  let sshTouched = false;
  const sshFiles = {
    listDir: async () => { sshTouched = true; throw new Error('unexpected ssh listDir'); },
    stat: async () => { sshTouched = true; throw new Error('unexpected ssh stat'); },
    read: async () => { sshTouched = true; throw new Error('unexpected ssh read'); },
  } as unknown as import('../main/services/ssh-files').SshFileService;
  const files = registerFileHandlers(new ChannelRegistry(), {
    workspaces,
    push: () => {},
    openPath: async () => {},
    revealPath: async () => {},
    trashPath: async () => {},
    openPreviewWindow: async () => {},
    requestSession: async () => ({}),
    mediaScope: scope,
    producedBySession: (path, id) => artifactPaths.has(id, path),
    toFileUrl: (path, sessionId) => media.grant(path, sessionId),
    sshOwner: () => 1,
    sshFiles,
  });

  try {
    for (const [filePath, expectedBytes] of [
      [ownPng, pngBytes],
      [ownMp4, mp4Bytes],
      [ownMp3, mp3Bytes],
      [ownWav, wavBytes],
    ] as const) {
      const grant = await files.artifactFileUrl({ sessionId: 'ssh-owner', filePath }) as { ok?: boolean; url?: string; error?: string };
      assert(grant.ok && grant.url, `SSH conversation previews ${filePath}: ${grant.error || 'missing URL'}`);
      assertEqual(sshTouched, false, `local scratch preview for ${filePath} never touches SSH`);
      const response = await media.respond(new Request(grant.url!));
      assertEqual(response.status, 200, `klaus-media serves ${filePath}`);
      assertEqual(Buffer.compare(Buffer.from(await response.arrayBuffer()), expectedBytes), 0, `exact bytes for ${filePath}`);
      assertEqual(await files.previewFilePath('ssh-owner', filePath), await realpath(filePath), `turn-end preview path resolves ${filePath}`);
    }

    // Remote SSH workspace paths remain rejected by local previewFilePath.
    let remoteRejected = false;
    try { await files.previewFilePath('ssh-owner', '/srv/app/remote.png'); } catch { remoteRejected = true; }
    assertEqual(remoteRejected, true, 'remote SSH path is still rejected by local previewFilePath');

    // `onPublished` -> `SessionArtifactPaths` authorizes the exact published file for the owning session only.
    const ledgerUrl = await media.grant(publishedPng, 'ssh-owner');
    assertEqual((await media.respond(new Request(ledgerUrl))).status, 200, 'onPublished ledger admits owning session');
    assertEqual(await scope(await realpath(publishedPng), 'ssh-foreign'), false, 'onPublished ledger stays isolated per session');

    const expectBlocked = async (sessionId: string, filePath: string, expectedDirectStatus: number, label: string) => {
      try {
        const res = await files.artifactFileUrl({ sessionId, filePath }) as { ok?: boolean };
        assert(!res.ok, label);
      } catch {
        // Hard IpcHandlerError refusal (e.g. path outside remote workspace) is also valid denial.
      }
      const direct = await media.respond(new Request(`klaus-media://localhost/${Buffer.from(filePath).toString('base64url')}?s=${encodeURIComponent(sessionId)}`));
      assertEqual(direct.status, expectedDirectStatus, `${label} (direct protocol)`);
    };

    await expectBlocked('ssh-owner', foreignPng, 403, 'cross-session localScratchDir media is refused');
    await expectBlocked('ssh-owner', escapeLink, 403, 'symlink escaping localScratchDir is refused');
    await expectBlocked('ssh-owner', ownJson, 404, 'non-media file inside localScratchDir is refused');
    await expectBlocked('ssh-owner', outsidePng, 403, 'arbitrary external local file is refused');
    await expectBlocked('ssh-unprepared', unpreparedPng, 403, 'unprepared SSH session cannot read localScratchDir');
    assertEqual(sshTouched, false, 'refused local paths never trigger SSH transport');
  } finally {
    files.close();
    media.close();
  }
});

void (async () => {
  const failed = await h.finish(join(__dirname, 'media-scope-result.json'), 'media-scope');
  for (const root of roots) await rm(root, { recursive: true, force: true });
  process.exit(failed);
})();
