import { mkdtemp, writeFile, rm, symlink, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MediaFiles } from '../main/services/media-files';
import { ImageActions } from '../main/services/image-actions';
import { SessionArtifactPaths, recordArtifactPathsFromChatEvent } from '../main/services/artifact-paths';
import { createConversationMediaLifecycle, createConversationMediaScope } from '../main/services/media-scope';
import { PNG_FIXTURE_BASE64 } from './fixtures/media';
import { assert, assertDeepEqual, assertEqual, assertRejects, Harness } from './harness';

const h = new Harness(), roots: string[] = [];
const imageActions = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/image-actions.json'), 'utf8')) as {
  copySuccess: { ok: boolean };
  copyFailure: { ok: boolean; error: string };
  remoteConversation: {
    sessionIdentity: string;
    remoteFilePath: string;
    localActions: string[];
    revealAllowed: boolean;
  };
};
const revocation = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/media-revocation.json'), 'utf8')) as {
  actions: Array<'session' | 'close'>; revokedResponseStatus: number; grantLimit: number;
};
function barrier() {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { started, release, wait: async () => { entered(); await pending; } };
}
for (const action of revocation.actions) {
  h.test(`${action} invalidates an ordinary grant while authorization is pending`, async () => {
    const f = await fixture(), blocked = barrier();
    const media = new MediaFiles(async () => { await blocked.wait(); return true; });
    const pending = media.grant(f.path, 's');
    await blocked.started;
    if (action === 'close') media.close(); else media.revokeSession('s');
    blocked.release();
    try { await assertRejects(() => pending, 'a revoked grant cannot publish a new capability'); }
    finally { media.close(); f.media.close(); }
  });
  h.test(`${action} invalidates an ordinary response while authorization is pending`, async () => {
    const f = await fixture(), blocked = barrier(); let hold = false;
    const media = new MediaFiles(async () => { if (hold) await blocked.wait(); return true; });
    const url = await media.grant(f.path, 's'); hold = true;
    const pending = media.respond(new Request(url));
    await blocked.started;
    if (action === 'close') media.close(); else media.revokeSession('s');
    blocked.release();
    try {
      const response = await pending;
      await response.arrayBuffer();
      assertEqual(response.status, revocation.revokedResponseStatus, 'a revoked response must not publish bytes');
    } finally { media.close(); f.media.close(); }
  });
  h.test(`${action} destroys an ordinary media stream already returned to the renderer`, async () => {
    const f = await fixture(); await writeFile(f.path, Buffer.alloc(4 * 1024 * 1024));
    const response = await f.media.respond(new Request(f.url));
    if (action === 'close') f.media.close(); else f.media.revokeSession('s');
    try { await assertRejects(() => response.arrayBuffer(), 'revoked stream must terminate'); }
    finally { f.media.close(); }
  });
}
h.test('grant eviction destroys ordinary streams and invalidates the evicted URL', async () => {
  const f = await fixture(); await writeFile(f.path, Buffer.alloc(4 * 1024 * 1024));
  const media = new MediaFiles(async () => true);
  try {
    const url = await media.grant(f.path, 'original');
    const response = await media.respond(new Request(url));
    for (let index = 0; index < revocation.grantLimit; index++) await media.grant(f.path, `other-${index}`);
    assertEqual((await media.respond(new Request(url))).status, 404, 'evicted URL');
    await assertRejects(() => response.arrayBuffer(), 'eviction terminates existing stream');
  } finally { media.close(); f.media.close(); }
});
h.test('legacy URLs revoke in-flight work but new reads still use current authorization', async () => {
  const f = await fixture(), blocked = barrier(); let hold = true, allowed = true;
  const media = new MediaFiles(async () => { if (hold) { hold = false; await blocked.wait(); } return allowed; });
  const url = `klaus-media://localhost/${Buffer.from(f.path).toString('base64url')}?s=s`;
  try {
    const pending = media.respond(new Request(url));
    await blocked.started; media.revokeSession('s'); blocked.release();
    assertEqual((await pending).status, revocation.revokedResponseStatus, 'pending legacy read is revoked');
    assertEqual(await (await media.respond(new Request(url))).text(), '0123456789', 'new legacy read rechecks authorization');
    await writeFile(f.path, Buffer.alloc(4 * 1024 * 1024));
    const response = await media.respond(new Request(url));
    media.revokeSession('s');
    await assertRejects(() => response.arrayBuffer(), 'legacy stream belongs to its session');
    allowed = false;
    assertEqual((await media.respond(new Request(url))).status, 403, 'new unauthorized legacy read remains forbidden');
  } finally { media.close(); f.media.close(); }
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-media-'))); roots.push(root);
  await mkdir(join(root, 'project'));
  const path = join(root, 'project', 'file.pdf'); await writeFile(path, '0123456789');
  const media = new MediaFiles(async (candidate, id) => candidate === path && id === 's');
  return { root, path, media, url: await media.grant(path, 's') };
}
h.test('approved media streams exact full, suffix and bounded ranges without active content', async () => {
  const f = await fixture();
  const response = await f.media.respond(new Request(f.url));
  assertEqual(await response.text(), '0123456789', 'full file');
  assertEqual(response.headers.get('content-type'), 'application/pdf', 'PDF viewer content type');
  assertEqual(response.headers.get('content-security-policy'), "default-src 'none'; sandbox", 'file cannot acquire app authority');
  const range = await f.media.respond(new Request(f.url, { headers: { Range: 'bytes=2-4' } }));
  assertEqual(range.status, 206, 'partial status');
  assertEqual(range.headers.get('content-range'), 'bytes 2-4/10', 'exact range');
  assertEqual(await range.text(), '234', 'only requested bytes');
  const suffix = await f.media.respond(new Request(f.url, { headers: { Range: 'bytes=-2' } }));
  assertEqual(await suffix.text(), '89', 'suffix');
  const head = await f.media.respond(new Request(f.url, { method: 'HEAD' }));
  assertEqual(head.headers.get('content-length'), '10', 'HEAD length');
  assertEqual(await head.text(), '', 'HEAD carries no body');
  f.media.close();
});
h.test('media rejects invalid ranges, methods, origins, forged paths and other conversations', async () => {
  const f = await fixture();
  for (const value of ['bytes=20-', 'bytes=5-2', 'bytes=0-1,3-4', 'bytes=-0']) {
    assertEqual((await f.media.respond(new Request(f.url, { headers: { Range: value } }))).status, 416, value);
  }
  assertEqual((await f.media.respond(new Request(f.url, { method: 'POST' }))).status, 405, 'no write method');
  assertEqual((await f.media.respond(new Request(f.url, { headers: { Origin: 'https://example.test' } }))).status, 403, 'external caller rejected');
  assertEqual((await f.media.respond(new Request('klaus-media://file/etc/passwd'))).status, 404, 'URL paths are not disk paths');
  await assertRejects(() => f.media.grant(f.path, 'another-session'), 'grant follows session scope');
  f.media.revokeSession('s');
  assertEqual((await f.media.respond(new Request(f.url))).status, 404, 'changed workspace revokes previous capabilities');
  f.media.close();
});
h.test('replacing an approved file with a symlink cannot reuse its capability', async () => {
  const f = await fixture(), other = join(f.root, 'other');
  await mkdir(other); await writeFile(join(other, 'file.pdf'), 'secret');
  await rm(join(f.root, 'project'), { recursive: true });
  await symlink(other, join(f.root, 'project'), process.platform === 'win32' ? 'junction' : 'dir');
  const response = await f.media.respond(new Request(f.url));
  assert(response.status === 403 || response.status === 404, 'symlink replacement refused');
  f.media.close();
});
h.test('synchronous frontend URLs are decoded strictly and checked against current session scope', async () => {
  const f = await fixture(), legacy = `klaus-media://localhost/${Buffer.from(f.path).toString('base64url')}?s=s`;
  assertEqual(await (await f.media.respond(new Request(legacy))).text(), '0123456789', 'existing frontend URL streams media');
  assertEqual((await f.media.respond(new Request(legacy.replace('?s=s', '?s=other')))).status, 403, 'other session cannot read it');
  assertEqual((await f.media.respond(new Request(legacy + '&unexpected=1'))).status, 404, 'unknown URL parameters refused');
  const text = join(f.root, 'project', 'private.txt'); await writeFile(text, 'private');
  assertEqual((await f.media.respond(new Request(`klaus-media://localhost/${Buffer.from(text).toString('base64url')}?s=s`))).status, 404, 'path URL cannot read arbitrary text');
  f.media.close();
});
h.test('legacy cache tokens isolate URLs without changing file authorization', async () => {
  const f = await fixture();
  const url = `klaus-media://localhost/${Buffer.from(f.path).toString('base64url')}?s=s`;
  const first = await f.media.respond(new Request(`${url}&v=first-1`));
  assertEqual(first.status, 200, 'valid token accepted');
  assertEqual(await first.text(), '0123456789', 'original bytes');
  await writeFile(f.path, 'replacement');
  const second = await f.media.respond(new Request(`${url}&v=second_2`));
  assertEqual(second.status, 200, 'new token accepted');
  assertEqual(await second.text(), 'replacement', 'updated bytes');
  for (const query of ['v=', 'v=%2F', `v=${'a'.repeat(65)}`, 'v=a&v=b', 's=s&v=a', 'v=a&unknown=b']) {
    assertEqual((await f.media.respond(new Request(`${url}&${query}`))).status, 404, query);
  }
  f.media.close();
});
h.test('directory deletion cancels ongoing streams and holds new media reads until released', async () => {
  const f = await fixture(); await writeFile(f.path, Buffer.alloc(4 * 1024 * 1024));
  const response = await f.media.respond(new Request(f.url));
  const release = await f.media.quiesceDirectory(join(f.root, 'project'));
  assertEqual((await f.media.respond(new Request(f.url))).status, 423, 'new media reads refused during removal');
  await assertRejects(() => response.arrayBuffer(), 'active stream ended before directory deletion');
  release(); assertEqual((await f.media.respond(new Request(f.url, { method: 'HEAD' }))).status, 200, 'release restores access');
  f.media.close();
});
h.test('image copy waits for the platform write before reporting success', async () => {
  const media = new MediaFiles(async () => false), blocked = barrier();
  const actions = new ImageActions({ media, saveDialog: async () => undefined, reveal: () => {},
    copyImage: async bytes => {
      assert(bytes.equals(Buffer.from(PNG_FIXTURE_BASE64, 'base64')), 'copy preserves the authorized image bytes');
      await blocked.wait();
    },
  });
  let settled = false;
  const pending = actions.copy({ data: PNG_FIXTURE_BASE64, mimeType: 'image/png' }).then(result => { settled = true; return result; });
  try {
    await blocked.started;
    await new Promise<void>(resolve => setImmediate(resolve));
    assertEqual(settled, false, 'an unfinished platform write cannot be acknowledged');
    blocked.release();
    assertDeepEqual(await pending, imageActions.copySuccess, 'the completed write succeeds');
  } finally { blocked.release(); media.close(); }
});
h.test('image copy reports an asynchronous platform rejection', async () => {
  const media = new MediaFiles(async () => false);
  const actions = new ImageActions({ media, saveDialog: async () => undefined, reveal: () => {},
    copyImage: async () => { throw new Error(imageActions.copyFailure.error); },
  });
  try {
    assertDeepEqual(await actions.copy({ data: PNG_FIXTURE_BASE64, mimeType: 'image/png' }), imageActions.copyFailure, 'a failed write stays failed');
  } finally { media.close(); }
});

h.test('image save and reveal retain owner scope, original bytes, MIME filename and cancellation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-image-actions-'))); roots.push(root);
  const path = join(root, 'verified, UI.png'), destination = join(root, 'copy.png'), png = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  await writeFile(path, png);
  const media = new MediaFiles(async (file, owner) => file === path && owner === 'owner');
  let chosen: string | undefined = destination, revealed = '', filename = '';
  const actions = new ImageActions({ media, saveDialog: async name => { filename = name; return chosen; },
    copyImage: () => {}, reveal: value => { revealed = value; } });
  try {
    assertEqual((await actions.read({ sessionId: 'foreign', filePath: path })).ok, false, 'another conversation cannot read this source');
    assertEqual((await actions.read({ sessionId: 'owner', filePath: path })).data, PNG_FIXTURE_BASE64, 'original authorized bytes');
    assertEqual((await actions.save({ sessionId: 'owner', filePath: path, name: 'Screenshot.jpg' })).ok, true, 'native save destination accepted');
    assertEqual(filename, 'Screenshot.png', 'filename follows original MIME');
    assert(Buffer.from(await import('node:fs/promises').then(fs => fs.readFile(destination))).equals(png), 'saved copy keeps original bytes');
    assertEqual((await actions.reveal({ sessionId: 'owner', filePath: path })).ok, true, 'scoped reveal');
    assertEqual(revealed, path, 'real source revealed');
    chosen = undefined;
    assertDeepEqual(await actions.save({ sessionId: 'owner', filePath: path }), { ok: true, cancelled: true }, 'cancellation is explicit');
  } finally { media.close(); }
});
h.test('image save revalidates a capability after the native dialog and refuses revoked bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klaus-image-save-revocation-')); roots.push(root);
  const path = join(root, 'UI.png'), destination = join(root, 'copy.png');
  await writeFile(path, Buffer.from(PNG_FIXTURE_BASE64, 'base64'));
  const media = new MediaFiles(async (_, owner) => owner === 'owner');
  const actions = new ImageActions({ media, saveDialog: async () => { media.revokeSession('owner'); return destination; },
    copyImage: () => {}, reveal: () => {} });
  try { assertEqual((await actions.save({ sessionId: 'owner', filePath: path })).ok, false, 'revoked capture cannot be saved'); }
  finally { media.close(); }
});

h.test('image inspection checks exact file ownership without transferring bytes and classifies failures', async () => {
  const f = await fixture(), path = join(f.root, 'project', 'verified.png');
  await writeFile(path, Buffer.from(PNG_FIXTURE_BASE64, 'base64'));
  const diagnostics: Array<Record<string, string | number>> = [];
  const media = new MediaFiles(async (candidate, id) => candidate === path && id === 'owner');
  const actions = new ImageActions({ media, saveDialog: async () => undefined, copyImage: () => {}, reveal: () => {}, diagnostic: row => diagnostics.push(row) });
  try {
    const result = await actions.read({ filePath: path, sessionId: 'owner', inspect: true });
    assertEqual(result.ok, true, 'a real owner can inspect');
    assertEqual(result.data, undefined, 'HEAD validation transfers no base64');
    assertEqual(result.mimeType, 'image/png', 'actual media type');
    assertEqual((await media.respond(new Request(String(result.url)))).status, 200, 'the returned capability serves that exact image');
    const denied = await actions.read({ filePath: path, sessionId: 'other', inspect: true });
    assertEqual(denied.reason, 'denied', 'a different owner cannot acquire the image');
    const missing = await actions.read({ filePath: join(f.root, 'browser-shot-spliced.jpg'), sessionId: 'owner', inspect: true });
    assertEqual(missing.reason, 'not-found', 'a fabricated filename is never mapped to another picture');
    const release = await media.quiesceDirectory(join(f.root, 'project'));
    assertEqual((await actions.read({ filePath: path, sessionId: 'owner', inspect: true })).reason, 'busy', 'temporary directory removal is distinguishable');
    release();
    assertEqual((await actions.read({ filePath: path, sessionId: 'owner', inspect: true })).ok, true, 'retry recovers after the directory lease is released');
    assertEqual((await actions.read({ filePath: path, sessionId: 'owner', inspect: true, loadFailed: true })).ok, true, 'a prior load error does not label readable metadata as corrupt');
    assertDeepEqual(diagnostics.map(row => row.reason), ['denied', 'not-found', 'busy', 'unavailable'], 'failed loads and validations are durably diagnosable');
    assertEqual(diagnostics.at(-1)?.status, 200, 'the successful reinspection is retained in the failure diagnostic');
  } finally { media.close(); f.media.close(); }
});

h.test('actual image bytes determine display and save MIME when the filename suffix is wrong', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-image-mime-'))); roots.push(root);
  const path = join(root, 'verification.jpg'), png = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  await writeFile(path, png);
  const media = new MediaFiles(async (candidate, owner) => candidate === path && owner === 'owner');
  const actions = new ImageActions({ media, saveDialog: async () => undefined, copyImage: () => {}, reveal: () => {} });
  try {
    const inspected = await actions.read({ filePath: path, sessionId: 'owner', inspect: true });
    assertEqual(inspected.mimeType, 'image/png', 'HEAD exposes the actual image format');
    const response = await media.respond(new Request(String(inspected.url)));
    assertEqual(response.headers.get('content-type'), 'image/png', 'GET agrees with inspection');
    assert(Buffer.from(await response.arrayBuffer()).equals(png), 'signature reads preserve the complete image stream');
    const read = await actions.read({ filePath: path, sessionId: 'owner' });
    assertEqual(read.name, 'verification.png', 'save filename follows the content instead of the wrong suffix');
    assertEqual(read.data, PNG_FIXTURE_BASE64, 'saving keeps the exact image bytes');
    const range = await media.respond(new Request(String(inspected.url), { headers: { Range: 'bytes=4-9' } }));
    assert(Buffer.from(await range.arrayBuffer()).equals(png.subarray(4, 10)), 'MIME probing does not shift range reads');
  } finally { media.close(); }
});

h.test('closing an idle live session preserves conversation video grants while rebinding or deletion revokes them', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'klaus-media-lifecycle-'))); roots.push(root);
  const configRoot = join(root, 'config'), workspaceA = join(root, 'workspace-a'), workspaceB = join(root, 'workspace-b'), external = join(root, 'movies');
  await mkdir(configRoot, { recursive: true });
  await mkdir(workspaceA, { recursive: true });
  await mkdir(workspaceB, { recursive: true });
  await mkdir(external, { recursive: true });
  const workspaceVideo = join(workspaceA, 'demo.mp4'), producedVideo = join(external, 'render.mp4');
  await writeFile(workspaceVideo, '0123456789abcdef');
  await writeFile(producedVideo, 'fedcba9876543210');

  let currentWorkdir = workspaceA, deleted = false;
  const ledger = new SessionArtifactPaths();
  recordArtifactPathsFromChatEvent(ledger, { type: 'diff_update', sessionId: 'conv-1', changes: [{ path: producedVideo, kind: 'create' }] });
  const scope = createConversationMediaScope({
    configRoot,
    prepareSessionMedia: async id => !deleted && id === 'conv-1',
    resolveSessionDirectory: () => currentWorkdir,
    extraRoots: () => [],
    producedBySession: (path, id) => ledger.has(id, path),
  });
  const media = new MediaFiles(scope);
  const lifecycle = createConversationMediaLifecycle(media);
  try {
    const workspaceUrl = await media.grant(workspaceVideo, 'conv-1');
    const producedUrl = await media.grant(producedVideo, 'conv-1');

    // Retiring the live engine session must keep existing capabilities and range reads working.
    lifecycle.onSessionClosed('conv-1');
    const workspaceRange = await media.respond(new Request(workspaceUrl, { headers: { Range: 'bytes=0-3' } }));
    assertEqual(workspaceRange.status, 206, 'workspace video capability survives idle session close');
    assertEqual(workspaceRange.headers.get('content-type'), 'video/mp4', 'MP4 content type preserved');
    assertEqual(await workspaceRange.text(), '0123', 'workspace video bytes stream after idle session close');
    const producedRange = await media.respond(new Request(producedUrl, { headers: { Range: 'bytes=0-3' } }));
    assertEqual(producedRange.status, 206, 'produced video capability survives idle session close');
    assertEqual(await producedRange.text(), 'fedc', 'produced video bytes stream after idle session close');

    // Rebinding the conversation's workspace directory revokes prior capabilities, while produced artifacts can mint a fresh token.
    currentWorkdir = workspaceB;
    lifecycle.onSessionWorkdirChanged('conv-1');
    assertEqual((await media.respond(new Request(workspaceUrl))).status, 404, 'workdir change revokes previous workspace capability');
    assertEqual((await media.respond(new Request(producedUrl))).status, 404, 'workdir change revokes previous session capability');
    const remintedProducedUrl = await media.grant(producedVideo, 'conv-1');
    assert(remintedProducedUrl !== producedUrl, 'reminted token replaces revoked token');
    assertEqual((await media.respond(new Request(remintedProducedUrl))).status, 200, 'reminted produced video streams cleanly');

    // Deleting the conversation revokes capabilities permanently.
    deleted = true;
    ledger.forget('conv-1');
    lifecycle.onSessionDeleted('conv-1');
    assertEqual((await media.respond(new Request(remintedProducedUrl))).status, 404, 'conversation deletion revokes capability');
    await assertRejects(() => media.grant(producedVideo, 'conv-1'), 'deleted conversation cannot mint new capability');
  } finally {
    media.close();
  }
});

h.test('remote conversation image actions inspect, read, save, and copy locally while refusing local reveal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'klaus-remote-img-'));
  roots.push(dir);
  const localMedia = new MediaFiles(async () => false);
  const pngBytes = Buffer.from(PNG_FIXTURE_BASE64, 'base64');
  let headCount = 0, getCount = 0, grantCount = 0, revealed = '', copiedBytes: Buffer | null = null, savedDefaultName = '';
  let remoteMode: 'ok' | 'missing' | 'denied' | 'busy' = 'ok';
  const actions = new ImageActions({
    media: localMedia,
    remoteMedia: {
      grant: async (hostId, filePath, sessionId) => {
        grantCount++;
        assertEqual(hostId, 'remote-host', 'parsed remote host identity');
        assertEqual(sessionId, 'remote-session', 'parsed remote session identity');
        if (remoteMode === 'missing') throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
        if (remoteMode === 'denied') throw Object.assign(new Error('path outside preview scope'), { code: 'EACCES' });
        if (remoteMode === 'busy') throw Object.assign(new Error('directory busy'), { code: 'DIRECTORY_BUSY' });
        return `klaus-media://remote/tok-${grantCount}/file?target=${encodeURIComponent(filePath)}`;
      },
      respond: async request => {
        const headers = { 'content-type': 'image/png', 'content-length': String(pngBytes.length) };
        if (request.method === 'HEAD') {
          headCount++;
          return new Response(null, { status: 200, headers });
        }
        getCount++;
        return new Response(new Uint8Array(pngBytes), { status: 200, headers });
      },
    },
    saveDialog: async name => {
      savedDefaultName = name;
      return join(dir, name);
    },
    copyImage: async bytes => {
      copiedBytes = bytes;
    },
    reveal: path => {
      revealed = path;
    },
  });

  const remoteSessionId = imageActions.remoteConversation.sessionIdentity;
  const remoteFilePath = imageActions.remoteConversation.remoteFilePath;

  const inspected = await actions.read({ sessionId: remoteSessionId, filePath: remoteFilePath, inspect: true });
  assertEqual(inspected.ok, true, 'remote metadata inspection succeeds');
  assertEqual(getCount, 0, 'remote metadata inspection uses HEAD without transferring image bytes');
  assertEqual(headCount, 1, 'remote metadata inspection issues one HEAD check');
  assertEqual(inspected.mimeType, 'image/png', 'recognized signature MIME preserved');
  assertEqual(inspected.name, 'test_3d_v2.png', 'mislabeled jpg suffix normalized to actual PNG signature');

  const backslashRead = await actions.read({ sessionId: remoteSessionId, filePath: 'C:\\tmp\\vc_stinger_inspect\\capture.png' });
  assertEqual(backslashRead.ok, true, 'Windows backslash remote path reads cleanly');
  assertEqual(backslashRead.name, 'capture.png', 'Windows backslash basename extracted cleanly');
  assertEqual(backslashRead.data, PNG_FIXTURE_BASE64, 'remote bytes returned as base64');

  const saved = await actions.save({ sessionId: remoteSessionId, filePath: remoteFilePath });
  assertEqual(saved.ok, true, 'remote image saves to local destination');
  assertEqual(savedDefaultName, 'test_3d_v2.png', 'save dialog receives normalized remote filename');
  assertDeepEqual(readFileSync(String(saved.filePath)), pngBytes, 'saved local file matches remote bytes');

  const copied = await actions.copy({ sessionId: remoteSessionId, filePath: remoteFilePath });
  assertEqual(copied.ok, true, 'remote image copies to local clipboard');
  assertDeepEqual(copiedBytes, pngBytes, 'clipboard receives remote image bytes');

  const grantsBeforeReveal = grantCount;
  const revealResult = await actions.reveal({ sessionId: remoteSessionId, filePath: remoteFilePath });
  assertEqual(revealResult.ok, imageActions.remoteConversation.revealAllowed, 'remote image refuses local file-manager reveal');
  assertEqual(revealed, '', 'local file-manager reveal not invoked for remote path');
  assertEqual(grantCount, grantsBeforeReveal, 'remote reveal refusal does not fetch remote grant or bytes');

  remoteMode = 'missing';
  assertEqual((await actions.read({ sessionId: remoteSessionId, filePath: remoteFilePath, inspect: true })).reason, 'not-found', 'remote missing file classified as not-found');
  remoteMode = 'denied';
  assertEqual((await actions.read({ sessionId: remoteSessionId, filePath: remoteFilePath, inspect: true })).reason, 'denied', 'remote out-of-scope file classified as denied');
  remoteMode = 'busy';
  assertEqual((await actions.read({ sessionId: remoteSessionId, filePath: remoteFilePath, inspect: true })).reason, 'busy', 'remote busy directory classified as busy');
  localMedia.close();
});

void (async () => {
  const failed = await h.finish(join(__dirname, 'media-files-result.json'), 'media-files');
  for (const root of roots) await rm(root, { recursive: true, force: true });
  process.exit(failed);
})();
