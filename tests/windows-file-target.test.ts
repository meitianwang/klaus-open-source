import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { ChannelRegistry } from '../main/ipc/registry';
import type { Json } from '../main/ipc/contract';
import { registerDocumentHandlers } from '../main/ipc/handlers/documents';
import { object } from '../main/services/service-types';
import { WidgetService } from '../main/services/widgets';
import { instanceActivation } from '../main/native/instance-guard';
import { SessionArtifactPaths, recordArtifactPathsFromChatEvent, recordArtifactPathsFromHistory } from '../main/services/artifact-paths';
import { AttachmentService } from '../main/services/attachments';
import { readInlineVisFragment, readInlineVisFragmentSync, readInlineVisPage } from '../main/services/inline-vis-read';
import type { WorkspaceStore } from '../main/services/workspaces';
import { assert, assertDeepEqual, assertEqual, assertRejects, Harness } from './harness';

const h = new Harness();
const { deny, allow } = JSON.parse(fs.readFileSync(join(__dirname, '../../contracts/vectors/artifact-preview-access-vectors.json'), 'utf8')).windowsTargets as {
  deny: string[]; allow: string[];
};

// This suite runs in its own process. Trap every first access, including on
// Windows itself, so no test opens a device or attempts to connect to a share.
async function withProbes(check: (probes: string[]) => Promise<void>): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const probes: string[] = [];
  function probe(path: unknown): never {
    probes.push(String(path));
    throw new Error('test probe');
  }
  try {
    if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'win32' });
    mock.method(fs, 'realpathSync', probe);
    mock.method(fs, 'existsSync', probe);
    mock.method(fs, 'statSync', probe);
    mock.method(fs, 'readFileSync', probe);
    mock.method(fs.promises, 'realpath', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'open', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'stat', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'readFile', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'mkdir', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'readdir', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'lstat', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'writeFile', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'rename', async (path: unknown) => probe(path));
    mock.method(fs.promises, 'rm', async (path: unknown) => probe(path));
    await check(probes);
  } finally {
    mock.restoreAll();
    Object.defineProperty(process, 'platform', platform);
  }
}

h.test('published media rejects special targets on stream, completion and history before resolution', () => withProbes(async probes => {
  const ledger = new SessionArtifactPaths({ publishedImageRoot: '//files/outputs' });
  const publish = (path: string) => {
    const text = '![](<'+ path + '>)';
    recordArtifactPathsFromChatEvent(ledger, { type: 'text_delta', sessionId: 's', text });
    recordArtifactPathsFromChatEvent(ledger, { type: 'message_complete', sessionId: 's' });
    recordArtifactPathsFromHistory(ledger, 's', { messages: [{ role: 'assistant', text }] });
  };
  for (const target of deny) publish(target.replaceAll('\\', '/') + '/plot.png');
  for (const target of ['//files/docs/CON.png', '//files/docs/plot:stream.png', 'file:///C:/docs/NUL.png', 'sandbox://files/pipe/plot.png']) publish(target);
  assertEqual(probes.length, 0, 'no metadata probes');
  publish('//files/docs/plot.png');
  assertEqual(probes.length, 3, 'all three ordinary publications reached resolution');
}));

h.test('both fragment readers and the remote page reader reject special targets before resolution', () => withProbes(async probes => {
  const root = '//files/config';
  const read = async (path: string) => {
    const line = '::klaus-inline-vis{path="' + path + '"}';
    const results = [readInlineVisFragmentSync(root, 's', line), await readInlineVisFragment(root, 's', line), await readInlineVisPage(root, 's', path)];
    for (const result of results) assert(!!result?.readError && result.contents === null, path);
  };
  for (const target of deny) await read(target.replaceAll('\\', '/') + '/page.html');
  assertEqual(probes.length, 0, 'no metadata probes');
  await read('//files/config/visualizations/s/page.html');
  assertEqual(probes.length, 3, 'ordinary page still requires realpath checks');
}));

h.test('attachment paths are rejected before acquiring a lease, including delegated and message input files', () => withProbes(async probes => {
  const service = new AttachmentService({
    withDirectoryOperation: () => { probes.push('lease'); throw new Error('test lease'); },
  } as unknown as WorkspaceStore);
  try {
    for (const path of [...deny, 'NUL/report.txt', 'report.txt:stream', 'CON/../ordinary.txt']) {
      const uploaded = await service.uploadPath({ path }) as { ok: boolean };
      assertEqual(uploaded.ok, false, path);
      for (const operation of [() => service.stageDelegatedFile(path), () => service.input('', [{ type: 'image', path }])]) {
        let refused = false;
        try { await operation(); } catch { refused = true; }
        assert(refused, path);
      }
    }
    assertEqual(probes.length, 0, 'no leases or file probes');
    for (const path of allow) await service.uploadPath({ path });
    assertEqual(probes.length, allow.length, 'ordinary paths reach the lease');
  } finally { await service.close(); }
}));

h.test('second-instance activation checks the original path before existence', () => withProbes(async probes => {
  for (const path of deny) assert(!instanceActivation(['Klaus', path]).openPaths, path);
  assertEqual(probes.length, 0, 'no existence probes');
  instanceActivation(['Klaus', 'C:/docs/report.ts', '//files/docs/report.ts']);
  assertEqual(probes.length, 2, 'ordinary drive and share reach the existence check');
}));

function documentFixture(probes: string[]) {
  const registry = new ChannelRegistry();
  let chosen: string | undefined;
  const service = registerDocumentHandlers(registry, {
    configRoot: 'C:/profile',
    withFiles: async () => { probes.push('lease'); return { ok: false, error: 'test lease' }; },
    openPath: async () => { probes.push('open'); },
    openMemoryWindow: async () => { probes.push('preview'); },
    chooseSpecExportPath: async () => { probes.push('dialog'); return chosen; },
    specScope: async () => { probes.push('scope'); return { roots: [], plans: [] }; },
  });
  const invoke = async (channel: string, payload: Json, role: 'main' | 'mobile' = 'main') =>
    object(await registry.lookup(channel)!({ role, senderId: 1, channel, args: [payload] }));
  return { service, invoke, choose(path: string) { chosen = path; } };
}

h.test('Spec reads, opens and revision writes refuse special paths before any lease', () => withProbes(async probes => {
  const f = documentFixture(probes);
  try {
    for (const path of [...deny, 'C:/profile/plans/NUL.md', 'C:/repo/.klaus/specs/notes:stream.md', 'C:/CON/../profile/plans/p.md']) {
      const payload = { sessionId: 'session-one', path, content: 'new', revision: '0'.repeat(64) };
      for (const role of ['main', 'mobile'] as const) {
        for (const channel of ['spec:read-doc', 'spec:open-doc', 'spec:save-doc']) {
          const result = await f.invoke(channel, payload, role);
          assert(typeof result.error === 'string' && !result.ok, channel);
        }
      }
    }
    assertEqual(probes.length, 0, 'no document access');
    for (const path of ['C:/profile/plans/notes.md', '//files/repo/.klaus/specs/plan.md']) {
      await f.invoke('spec:read-doc', { path });
    }
    assertDeepEqual(probes, ['lease', 'lease'], 'ordinary Spec paths still require a lease');
  } finally { await f.service.close(); }
}));

h.test('Spec export checks the suggested file name and the chosen destination', () => withProbes(async probes => {
  const f = documentFixture(probes);
  try {
    for (const name of [...deny, 'CON.md']) {
      const result = await f.invoke('spec:save-doc', { name, content: 'new' });
      assertEqual(result.ok, false, 'reserved name refused');
    }
    assertEqual(probes.length, 0, 'no dialog for a device name');
    for (const path of deny) {
      f.choose(path);
      assertEqual((await f.invoke('spec:save-doc', { name: 'plan.md', content: 'new' })).ok, false, path);
    }
    assertDeepEqual(probes, deny.map(() => 'dialog'), 'no lease or write after the dialog');
  } finally { await f.service.close(); }
}));

h.test('memory paths are checked before the profile lease and project lookup', () => withProbes(async probes => {
  const f = documentFixture(probes);
  try {
    for (const path of [...deny, 'agent-memory/CON.md', 'projects/PRN/memory/test.md', 'agent-memory/NUL/../ok.md', 'agent-memory/note.md:stream']) {
      for (const field of ['filePath', 'relPath']) {
        assertEqual((await f.invoke('memory:read-file', { [field]: path })).ok, false, path);
      }
      assertEqual((await f.invoke('memory:open-window', { filePath: path })).ok, false, path);
    }
    assertEqual(probes.length, 0, 'no memory access');
    await f.invoke('memory:read-file', { relPath: 'agent-memory/note.md' });
    await f.invoke('memory:open-window', { filePath: 'C:/profile/projects/demo/memory/test.md' });
    assertDeepEqual(probes, ['lease', 'lease'], 'ordinary memory files still require a lease');
  } finally { await f.service.close(); }
}));

h.test('widget templates and snapshot paths are checked before storage or workdir access', () => withProbes(async probes => {
  const service = new WidgetService('C:/profile', () => { probes.push('workdir'); return 'C:/repo'; });
  const id = 'session-one';
  for (const path of [...deny, '.klaus/widgets/CON.html', '.klaus/widgets/a.html:stream', 'NUL/../plot.html']) {
    await assertRejects(() => service.run({ title: 'Graph', widget_path: path }, id, 'call'), path);
    await assertRejects(() => service.snapshotPath(id, '0'.repeat(64), 1, path), path);
  }
  assertEqual(probes.length, 0, 'no widget directory or template access');
  for (const path of ['.klaus/widgets/plot.html', 'C:/profile/skills/chart.html', '//files/repo/.klaus/widgets/plot.html']) {
    await assertRejects(() => service.run({ title: 'Graph', widget_path: path }, id, 'call'), 'ordinary path reaches storage trap');
  }
  assertEqual(probes.length, 3, 'ordinary templates still use session storage');
}));

h.test('ordinary files retain scope, revision and session checks on the host filesystem', async () => {
  const root = await fs.promises.mkdtemp(join(tmpdir(), 'file-target-'));
  const project = join(root, 'project');
  const sessionId = 'session-one';
  const registry = new ChannelRegistry();
  const opened: string[] = [];
  const documents = registerDocumentHandlers(registry, {
    configRoot: root,
    withFiles: async (_paths, work) => work(),
    openPath: async path => { opened.push(path); },
    openMemoryWindow: async path => { opened.push(path); },
    chooseSpecExportPath: async () => join(root, 'export.md'),
    specScope: async id => ({ roots: id === sessionId ? [project] : [], plans: [] }),
  });
  const widgets = new WidgetService(root, () => project);
  try {
    // POSIX allows colons in ordinary names. Windows uses a plain local name.
    const stem = process.platform === 'win32' ? 'report' : 'report:part';
    const specs = join(project, '.klaus', 'specs');
    const templates = join(project, '.klaus', 'widgets');
    const memory = join(root, 'agent-memory');
    for (const dir of [specs, templates, memory]) await fs.promises.mkdir(dir, { recursive: true });
    const path = join(specs, stem + '.md');
    await fs.promises.writeFile(path, 'old');
    const spec = object(await documents.readSpec({ sessionId, path }));
    assertEqual(spec.content, 'old', 'scoped read');
    assert(typeof spec.revision === 'string', 'revision');
    assertEqual(object(await documents.openSpec({ sessionId, path })).ok, true, 'open');
    assertEqual(object(await documents.openSpec({ sessionId: 'other', path })).ok, false, 'wrong project');
    const edit = { sessionId, path, revision: spec.revision, content: 'updated' };
    assertEqual(object(await documents.saveSpec(edit)).ok, true, 'scoped edit');
    assertEqual(object(await documents.saveSpec(edit)).ok, false, 'stale revision');
    assertEqual(await fs.promises.readFile(path, 'utf8'), 'updated', 'saved bytes');
    assertEqual(object(await documents.saveSpec({ name: 'plan.md', content: 'export' })).ok, true, 'export');
    assertEqual(await fs.promises.readFile(join(root, 'export.md'), 'utf8'), 'export', 'export bytes');
    const filePath = join(memory, stem + '.md');
    await fs.promises.writeFile(filePath, 'memo');
    assertEqual(object(await documents.readMemory({ relPath: join('agent-memory', stem + '.md') })).content, 'memo', 'memory read');
    assertEqual(object(await documents.openMemory({ filePath })).ok, true, 'memory preview');
    assertEqual(object(await documents.openMemory({ filePath: path })).ok, false, 'outside memory');
    assertDeepEqual(opened, [await fs.promises.realpath(path), await fs.promises.realpath(filePath)], 'only owned files opened');
    const name = stem + '.html';
    await fs.promises.writeFile(join(templates, name), '<p>chart</p>');
    const result = await widgets.run({ title: 'Chart', widget_path: join('.klaus', 'widgets', name) }, sessionId, 'chart');
    const snapshot = JSON.parse((result as { contentItems: { text: string }[] }).contentItems[0]!.text);
    const getSnapshot = (id: string) => widgets.snapshotPath(id, snapshot.widgetId, snapshot.revision, snapshot.path);
    assertEqual((await getSnapshot(sessionId)).currentRevision, 1, 'scoped widget');
    await assertRejects(() => getSnapshot('session-two'), 'cross-session widget');
    const outside = join(root, name);
    await fs.promises.writeFile(outside, '<p>outside</p>');
    await assertRejects(() => widgets.run({ title: 'Outside', widget_path: outside }, sessionId, 'other'), 'outside allowed roots');
  } finally {
    await documents.close();
    await fs.promises.rm(root, { force: true, recursive: true });
  }
});

h.test('a remote project can still use an absolute template in local user skills', async () => {
  const root = await fs.promises.mkdtemp(join(tmpdir(), 'widget-skill-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    await fs.promises.mkdir(join(root, 'skills'));
    const path = join(root, 'skills', 'local.html');
    await fs.promises.writeFile(path, '<p>local</p>');
    if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'win32' });
    const service = new WidgetService(root, () => 'ssh://example.invalid/project');
    const result = await service.run({ title: 'Local', widget_path: path }, 'session-one', 'local');
    assertEqual(object(result).success, true, 'local skills remain available');
    await assertRejects(() => service.run({ title: 'Relative', widget_path: 'chart.html' }, 'session-one', 'relative'), 'no relative local project');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    await fs.promises.rm(root, { force: true, recursive: true });
  }
});

void h.finish(join(__dirname, 'windows-file-target-result.json'), 'windows-file-target').then(code => process.exit(code));
