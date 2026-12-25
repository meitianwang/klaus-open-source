import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { WorkspaceStore } from '../main/services/workspaces';
import { FileService } from '../main/services/files';
import { SshConnectionPool } from '../main/services/ssh-pool';
import { SshFileService, containRemote, splitSshWorkdir } from '../main/services/ssh-files';
import { IpcHandlerError } from '../main/ipc/registry';
import type { SshResult } from '../main/native/ssh';
import { registerRemoteWorkspaceTools } from '../main/services/remote-tools';
import { DynamicTools } from '../main/sessions/dynamic-tools';
import { localScratchDir, remoteWorkspaceDirective } from '../main/services/session-init';
import { Harness, assert, assertEqual, assertRejects } from './harness';

const h = new Harness(), roots: string[] = [];
const vector = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/remote-workspace-vectors.json'), 'utf8')) as {
  mentionSearch: { relativeFile: string; draftPrefix: string; directory: string };
  remoteTools: string[]; readOnlyRemoteTools: string[]; terminalRefusalCode: string; searchRefusalCode: string;
  containment: { accepts: string[]; refuses: string[] }; remoteNodeFields: string[] };
const addonPath = join(__dirname, '../../native/artifacts', `klaus-native-${process.platform}-${process.arch}.node`);
const sshFixtureBinary = process.env.KLAUS_SSH_FIXTURE_BINARY || join(__dirname, '../../native/target/debug', process.platform === 'win32' ? 'klaus-ssh-fixture.exe' : 'klaus-ssh-fixture');

interface Fixture { root: string; work: string; port: number; home: string }
async function startSshd(): Promise<Fixture & { stop(): void }> {
  const root = await mkdtemp(join(tmpdir(), 'klaus-ssh-remote-')); roots.push(root);
  const home = join(root, 'ssh-user'), work = join(root, 'ssh-fixture');
  await mkdir(join(home, '.ssh'), { recursive: true }); await mkdir(work, { recursive: true });
  const child = spawn(sshFixtureBinary, [work], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, KLAUS_SSH_FIXTURE_REAL_SHELL: '1' } });
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('SSH fixture startup timed out')), 15000);
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', () => { clearTimeout(timer); fail(new Error('SSH fixture exited before startup')); });
    child.stdout!.on('data', (bytes: Buffer) => { if (bytes.toString().includes('SSH fixture ready')) { clearTimeout(timer); done(); } });
  });
  const port = (JSON.parse(await readFile(join(work, 'fixture.json'), 'utf8')) as { port: number }).port;
  await writeFile(join(home, '.ssh/config'), `Host fixture\n  HostName 127.0.0.1\n  User fixture\n  Port ${port}\n`);
  return { root, work, port, home, stop: () => { child.kill(); } };
}
function poolFor(home: string, deliver: (challenge: { requestId: string; prompt: string }) => void): SshConnectionPool {
  return new SshConnectionPool({
    userHome: home, localUser: 'fixture', agentPath: null, addonPath,
    deliver: async (_sender, _channel, value) => deliver(value as { requestId: string; prompt: string }),
  });
}

h.test('ssh workdir strings split into a transport target and a contained remote root', () => {
  const parsed = splitSshWorkdir('ssh://alice@example.com:2222/srv/project');
  assert(parsed !== null, 'a valid workdir parses');
  assertEqual(parsed!.target.host, 'example.com', 'host');
  assertEqual(parsed!.target.user, 'alice', 'user');
  assertEqual(parsed!.target.port, 2222, 'port');
  assertEqual(parsed!.path, '/srv/project', 'remote root');
  assertEqual(splitSshWorkdir('/local/path'), null, 'local paths are not remote');
  assertEqual(splitSshWorkdir('ssh://host'), null, 'a missing root is rejected');
  assertEqual(splitSshWorkdir('ssh://host/..\0/etc'), null, 'NUL bytes are rejected');
});

h.test('remote paths cannot escape the remote root', () => {
  assertEqual(containRemote('/srv/project', 'src/main.rs'), '/srv/project/src/main.rs', 'relative paths join the root');
  assertEqual(containRemote('/srv/project', '/srv/project/src'), '/srv/project/src', 'absolute in-root paths pass');
  for (const accepted of vector.containment.accepts) assert(containRemote('/srv/project', accepted).startsWith('/srv/project'), `accepts ${accepted}`);
  for (const refused of vector.containment.refuses) assertRejects(async () => containRemote('/srv/project', refused), `refuses ${refused}`);
});

h.test('remote sessions keep the engine on a local scratch directory', () => {
  const root = join(tmpdir(), 'klaus-scratch-check');
  const scratch = localScratchDir('remote-check-session', root);
  assertEqual(scratch, join(root, 'sessions', 'remote-check-session'), 'the scratch directory is local and deterministic');
  const directive = remoteWorkspaceDirective('ssh://user@host:/srv/project');
  assert(directive.includes('remote_exec') && directive.includes('remote_read') && directive.includes('ssh://user@host:/srv/project'), 'the directive names the tools and the root');
  roots.push(root);
});

h.test('only remote observation tools declare read-only access to the engine', () => {
  const tools = new DynamicTools({
    request: async () => { throw new Error('Unexpected tool call'); },
    knownSession: () => false, log: () => {},
  });
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected remote operation'); };
  registerRemoteWorkspaceTools(tools, {
    binding: () => null,
    sshFiles: { listDir: unexpected, read: unexpected, grep: unexpected, walk: unexpected, write: unexpected, exec: unexpected },
  });
  const specs = tools.packDefinitions(tools.definitions()) as { name: string; readOnly?: boolean }[];
  assertEqual(specs.map(spec => spec.name).sort().join(','), [...vector.remoteTools].sort().join(','), 'all remote tools');
  for (const spec of specs) {
    assertEqual(spec.readOnly === true, vector.readOnlyRemoteTools.includes(spec.name), spec.name);
  }
});

h.test('the SSH file service lists, reads, writes, searches and execs over a real sshd', async () => {
  if (!existsSync(sshFixtureBinary) || !existsSync(addonPath)) { h.info('remote-workspace', 'ssh fixture or native addon missing; skipped'); return; }
  const fixture = await startSshd();
  const challenges: string[] = [];
  const holder: { pool: SshConnectionPool | null } = { pool: null };
  const pool = poolFor(fixture.home, challenge => { challenges.push(challenge.prompt); holder.pool?.answerPrompt(1, challenge.requestId, 'fixture-password'); });
  holder.pool = pool;
  const files = new SshFileService({ pool });
  pool.attachOwner(1);
  const workdir = { target: { host: '127.0.0.1', user: 'fixture', port: fixture.port }, path: fixture.work };
  try {
    await files.createDirectory(1, workdir, 'demo/src');
    await files.write(1, workdir, 'demo/src/app.ts', Buffer.from('export const answer = 42;\n// 远程文件\n'));
    await files.write(1, workdir, 'demo/notes.md', Buffer.from('hello remote world\n'));
    const read = await files.read(1, workdir, 'demo/src/app.ts');
    assertEqual(read.content.toString('utf8'), 'export const answer = 42;\n// 远程文件\n', 'exact remote bytes round-trip');
    assertEqual(read.complete, true, 'small reads are complete');
    const listed = await files.listDir(1, workdir, 'demo');
    const names = listed.nodes.map(node => node.name).sort();
    assertEqual(JSON.stringify(names), JSON.stringify(['notes.md', 'src']), 'one round trip lists the directory');
    assertEqual(JSON.stringify(Object.keys(listed.nodes[0]!).sort()), JSON.stringify([...vector.remoteNodeFields].sort()), 'remote node fields are committed');
    assert(listed.nodes.find(node => node.name === 'notes.md')!.size === 19, 'entry sizes come back');
    const stat = await files.stat(1, workdir, 'demo/src/app.ts');
    assertEqual(stat!.isFile, true, 'stat reports a file');
    assertEqual(stat!.size, Buffer.byteLength('export const answer = 42;\n// 远程文件\n'), 'stat size matches');
    const grep = await files.grep(1, workdir, 'demo', 'answer');
    assertEqual(grep.hits.length, 1, 'remote grep finds the line');
    assertEqual(grep.hits[0]!.path, 'src/app.ts', 'grep paths are root-relative');
    const walk = await files.walk(1, workdir, 'demo');
    assertEqual(walk.paths.sort().join(','), 'notes.md,src/app.ts', 'remote find enumerates files');
    const exec = await files.exec(1, workdir, 'printf %s "$PWD"');
    assertEqual(exec.stdout.toString('utf8'), fixture.work, 'exec starts in the remote root');
    const renamed = await files.rename(1, workdir, 'demo/notes.md', 'notes2.md');
    assertEqual(renamed, `${fixture.work}/demo/notes2.md`, 'rename returns the new remote path');
    await files.remove(1, workdir, 'demo/notes2.md');
    assertEqual(await files.stat(1, workdir, 'demo/notes2.md'), null, 'removed entries disappear');
    assert(challenges.length >= 1, 'the password challenge reached the owner prompt');
    assertRejects(async () => files.read(1, workdir, '../../etc/passwd'), 'reads outside the root are refused');
  } finally {
    await pool.shutdown(5000);
    fixture.stop();
  }
});

h.test('the file panel and the remote tools share the SSH file service', async () => {
  if (!existsSync(sshFixtureBinary) || !existsSync(addonPath)) { h.info('remote-workspace', 'ssh fixture or native addon missing; skipped'); return; }
  const fixture = await startSshd();
  const holder: { pool: SshConnectionPool | null } = { pool: null };
  const pool = poolFor(fixture.home, challenge => { holder.pool?.answerPrompt(7, challenge.requestId, 'fixture-password'); });
  holder.pool = pool;
  const files = new SshFileService({ pool });
  pool.attachOwner(7);
  const root = await mkdtemp(join(tmpdir(), 'klaus-remote-fs-')); roots.push(root);
  const workspaces = new WorkspaceStore({ configRoot: root, push: () => {}, onSessionWorkdirChanged: () => {}, pickDirectory: async () => null });
  workspaces.bindSession('remote-chat', { workdir: `ssh://fixture@127.0.0.1:${fixture.port}${fixture.work}` });
  const service = new FileService({
    workspaces, push: () => {}, openPath: async () => {}, revealPath: () => {}, trashPath: async () => {},
    openPreviewWindow: async () => {}, requestSession: async () => ({}), sshFiles: files, sshOwner: () => 7,
  });
  const workdir = splitSshWorkdir(`ssh://fixture@127.0.0.1:${fixture.port}${fixture.work}`)!;
  try {
    await files.write(7, workdir, 'panel/file.txt', Buffer.from('panel content\n'));
    const list = await service.list({ sessionId: 'remote-chat', filePath: `${fixture.work}/panel` });
    const tree = (list as { tree: { name: string; isDir: boolean; childrenLoaded?: boolean }[] }).tree;
    assertEqual(tree.length, 1, 'the panel lists the remote directory');
    assertEqual(tree[0]!.name, 'file.txt', 'entry name');
    const filtered = await service.search({ sessionId: 'remote-chat', query: 'file.txt' }) as { hits: { rel: string }[]; truncated: boolean };
    assertEqual(filtered.hits.length, 1, 'the browser filename filter scans the remote workspace');
    assertEqual(filtered.hits[0]!.rel, `${fixture.work}/panel/file.txt`, 'filter results retain their remote absolute paths');
    assertEqual(filtered.truncated, false, 'small remote filename scans are complete');
    const mentionRoot = workspaces.resolveSessionDirectory('remote-chat');
    const search = (sessionId: string, query: string, senderId = 7) => service.search({ sessionId, query, mentionRoot }, senderId) as Promise<{ hits: { rel: string; isDir: boolean }[] }>;
    const draft = vector.mentionSearch.draftPrefix + mentionRoot;
    await assertRejects(() => search('remote-chat', 'file', 8), 'a different window cannot reuse the transport');
    await assertRejects(() => service.search({ sessionId: draft + '/private', query: 'file', mentionRoot: mentionRoot + '/private' }, 7), 'unregistered SSH drafts are refused');
    await assertRejects(() => service.search({ sessionId: 'remote-chat', query: 'file', mentionRoot: mentionRoot + '/other' }, 7), 'stale search scope is refused');
    workspaces.projectsAdd({ path: mentionRoot });
    for (const scope of [draft, 'remote-chat']) {
      const result = await search(scope, 'pnlfltxt');
      assertEqual(result.hits[0]?.rel, vector.mentionSearch.relativeFile, 'SSH mentions retain a root-relative path');
      assert((await search(scope, '')).hits.some(hit => hit.isDir && hit.rel === vector.mentionSearch.directory), 'empty queries browse directories');
    }
    for (const workdir of ['ssh://other.example/project', mentionRoot + '/panel']) {
      const pending = search('remote-chat', 'file');
      workspaces.bindSession('remote-chat', { workdir });
      await assertRejects(() => pending, 'rebinding invalidates hits already in flight');
      workspaces.bindSession('remote-chat', { workdir: mentionRoot });
    }
    const artifact = await service.readArtifact({ sessionId: 'remote-chat', filePath: `${fixture.work}/panel/file.txt` });
    assertEqual((artifact as { content?: string }).content, 'panel content\n', 'the panel reads remote content');
    const written = await service.write({ sessionId: 'remote-chat', filePath: `${fixture.work}/panel/file.txt`, content: 'edited remotely\n' });
    assertEqual((written as { ok?: boolean }).ok, true, 'the panel writes remote content');
    assertEqual((await files.read(7, workdir, 'panel/file.txt')).content.toString('utf8'), 'edited remotely\n', 'the write landed on the remote');
    const tools = new Map<string, (args: unknown, sessionId: string) => Promise<{ success?: boolean; contentItems?: { text?: string }[] }>>();
    registerRemoteWorkspaceTools({ register: (spec: { name: string }, handler: (args: unknown, sessionId: string) => Promise<unknown>) => { tools.set(spec.name, handler as never); } } as never, {
      sshFiles: files, binding: id => id === 'remote-chat' ? { workdir, senderId: 7 } : null,
    });
    const names = [...tools.keys()].sort();
    assertEqual(names.join(','), [...vector.remoteTools].sort().join(','), 'the remote tool set is exactly the committed six');
    const listed = await tools.get('remote_list')!({}, 'remote-chat');
    assert(listed.contentItems![0]!.text!.includes('panel'), 'remote_list reaches the remote root');
    let denied: { success?: boolean } = { success: true };
    try { await tools.get('remote_read')!({ path: 'panel/file.txt' }, 'local-chat'); }
    catch { denied = { success: false }; }
    assertEqual(denied.success, false, 'a local session gets no remote access');
    const fetched = await tools.get('remote_read')!({ path: vector.mentionSearch.relativeFile }, 'remote-chat');
    assert(fetched.contentItems![0]!.text!.includes('edited remotely'), 'the selected relative file resolves in the SSH workspace');
    const exec = await tools.get('remote_exec')!({ command: 'printf %s remote-shell' }, 'remote-chat');
    assert(exec.contentItems![0]!.text!.includes('remote-shell'), 'remote_exec runs on the remote');
    await pool.detachOwner(7);
    await assertRejects(() => search(draft, 'file'), 'cached draft hits expire with the connection');
    await assertRejects(() => search('remote-chat', 'file'), 'cached chat hits expire with the connection');
  } finally {
    await pool.shutdown(5000);
    fixture.stop();
  }
});

h.test('remote bindings resolve without a local directory and local-only surfaces refuse loudly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klaus-remote-bind-')); roots.push(root);
  const workspaces = new WorkspaceStore({ configRoot: root, push: () => {}, onSessionWorkdirChanged: () => {}, pickDirectory: async () => null });
  workspaces.bindSession('remote-chat', { workdir: 'ssh://user@host:22/srv/project' });
  const binding = workspaces.remoteBinding('remote-chat');
  assert(binding !== null, 'the binding parses');
  assertEqual(binding!.path, '/srv/project', 'the remote root survives binding');
  assertEqual(workspaces.resolveSessionDirectory('remote-chat'), 'ssh://user@host:22/srv/project', 'raw resolution returns the URL');
  let code = '';
  try { workspaces.requireLocalSessionDirectory('remote-chat'); } catch (error) { code = (error as { code?: string }).code ?? ''; }
  assertEqual(code, vector.terminalRefusalCode, 'local-only consumers refuse with the committed code');
  assertEqual(workspaces.remoteBinding('missing'), null, 'unbound sessions are not remote');
});

async function listTempArtifacts(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.includes('.klaus-tmp.'));
}

function runLocalSh(command: string): Promise<SshResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve({
      stdout: Buffer.concat(out), stderr: Buffer.concat(err),
      exitCode, signal: signal ?? null, outputComplete: true,
    }));
  });
}

h.test('atomic SSH writes handle multi-chunk, empty files, modes, read-only targets, symlinks, and special paths over a real sshd', async () => {
  if (!existsSync(sshFixtureBinary) || !existsSync(addonPath)) { h.info('remote-workspace', 'ssh fixture or native addon missing; skipped'); return; }
  const fixture = await startSshd();
  const holder: { pool: SshConnectionPool | null } = { pool: null };
  const pool = poolFor(fixture.home, challenge => { holder.pool?.answerPrompt(11, challenge.requestId, 'fixture-password'); });
  holder.pool = pool;
  const files = new SshFileService({ pool });
  pool.attachOwner(11);
  const workdir = { target: { host: '127.0.0.1', user: 'fixture', port: fixture.port }, path: fixture.work };
  try {
    // 1. Multi-chunk create & overwrite (> 15 KiB) with binary + UTF-8 content
    const largeCreate = Buffer.concat([Buffer.from('header-中文\n'), Buffer.alloc(48 * 1024, 0x5a), Buffer.from([0x00, 0xff, 0x0a])]);
    await files.write(11, workdir, 'atomic/large.bin', largeCreate);
    assert(Buffer.compare(await readFile(join(fixture.work, 'atomic/large.bin')), largeCreate) === 0, 'multi-chunk create matches exact bytes');
    assertEqual((await listTempArtifacts(join(fixture.work, 'atomic'))).length, 0, 'no temp files left after multi-chunk create');

    const largeOverwrite = Buffer.concat([Buffer.from('replaced-内容\n'), Buffer.alloc(52 * 1024, 0x6b), Buffer.from('tail')]);
    await files.write(11, workdir, 'atomic/large.bin', largeOverwrite);
    assert(Buffer.compare(await readFile(join(fixture.work, 'atomic/large.bin')), largeOverwrite) === 0, 'multi-chunk overwrite matches exact bytes');
    assertEqual((await listTempArtifacts(join(fixture.work, 'atomic'))).length, 0, 'no temp files left after multi-chunk overwrite');

    // 2. 0-byte create & overwrite
    await files.write(11, workdir, 'atomic/empty-new.txt', Buffer.alloc(0));
    assertEqual((await readFile(join(fixture.work, 'atomic/empty-new.txt'))).length, 0, '0-byte file created');
    await writeFile(join(fixture.work, 'atomic/empty-overwrite.txt'), 'non-empty content');
    await files.write(11, workdir, 'atomic/empty-overwrite.txt', Buffer.alloc(0));
    assertEqual((await readFile(join(fixture.work, 'atomic/empty-overwrite.txt'))).length, 0, '0-byte overwrite truncates cleanly');
    assertEqual((await listTempArtifacts(join(fixture.work, 'atomic'))).length, 0, 'no temp files left after 0-byte writes');

    // 3. Preserve existing modes (0600 single-chunk, 0755 multi-chunk)
    const secretPath = join(fixture.work, 'atomic/secret.key');
    await writeFile(secretPath, 'old-secret');
    await chmod(secretPath, 0o600);
    await files.write(11, workdir, 'atomic/secret.key', Buffer.from('new-secret'));
    assertEqual((await stat(secretPath)).mode & 0o777, 0o600, 'existing 0600 mode preserved');
    assertEqual(await readFile(secretPath, 'utf8'), 'new-secret', '0600 file content updated');

    const scriptPath = join(fixture.work, 'atomic/run.sh');
    await writeFile(scriptPath, '#!/bin/sh\necho old\n');
    await chmod(scriptPath, 0o755);
    const largeScript = Buffer.from(`#!/bin/sh\n# ${'x'.repeat(22 * 1024)}\necho new\n`);
    await files.write(11, workdir, 'atomic/run.sh', largeScript);
    assertEqual((await stat(scriptPath)).mode & 0o777, 0o755, 'existing 0755 mode preserved across multi-chunk write');
    assert(Buffer.compare(await readFile(scriptPath), largeScript) === 0, '0755 multi-chunk content updated');

    // 4. Read-only target refused without altering content
    const lockedPath = join(fixture.work, 'atomic/locked.txt');
    await writeFile(lockedPath, 'immutable original');
    await chmod(lockedPath, 0o444);
    await assertRejects(() => files.write(11, workdir, 'atomic/locked.txt', Buffer.from('should fail')), 'read-only target is refused');
    assertEqual(await readFile(lockedPath, 'utf8'), 'immutable original', 'read-only target content stays intact');
    assertEqual((await listTempArtifacts(join(fixture.work, 'atomic'))).length, 0, 'no temp files left after read-only refusal');
    await chmod(lockedPath, 0o644);

    // 5. Symlink write-through: same-dir relative, multi-level cross-dir, dangling, and loop refusal
    const symDir = join(fixture.work, 'sym');
    const midDir = join(fixture.work, 'mid');
    const targetDir = join(fixture.work, 'targets');
    await mkdir(symDir, { recursive: true });
    await mkdir(midDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });

    const realSame = join(symDir, 'real-a.txt');
    await writeFile(realSame, 'before-rel');
    await chmod(realSame, 0o755);
    await symlink('real-a.txt', join(symDir, 'rel-link.txt'));
    const multiSymPayload = Buffer.from(`sym-updated-${'y'.repeat(20 * 1024)}`);
    await files.write(11, workdir, 'sym/rel-link.txt', multiSymPayload);
    assert((await lstat(join(symDir, 'rel-link.txt'))).isSymbolicLink(), 'relative symlink remains a symlink');
    assert(Buffer.compare(await readFile(realSame), multiSymPayload) === 0, 'relative symlink target updated atomically');
    assertEqual((await stat(realSame)).mode & 0o777, 0o755, 'relative symlink real target mode preserved');
    assertEqual((await listTempArtifacts(symDir)).length, 0, 'no temp files left in symlink directory');

    const finalTarget = join(targetDir, 'final.txt');
    await writeFile(finalTarget, 'before-chain');
    await symlink('../targets/final.txt', join(midDir, 'hop.txt'));
    await symlink('../mid/hop.txt', join(symDir, 'chain.txt'));
    await files.write(11, workdir, 'sym/chain.txt', Buffer.from('chained-update'));
    assert((await lstat(join(symDir, 'chain.txt'))).isSymbolicLink(), 'outer chained symlink remains a symlink');
    assert((await lstat(join(midDir, 'hop.txt'))).isSymbolicLink(), 'inner chained symlink remains a symlink');
    assertEqual(await readFile(finalTarget, 'utf8'), 'chained-update', 'chained symlink real target updated');
    assertEqual((await listTempArtifacts(symDir)).length, 0, 'no temp files left in outer symlink dir');
    assertEqual((await listTempArtifacts(midDir)).length, 0, 'no temp files left in intermediate symlink dir');
    assertEqual((await listTempArtifacts(targetDir)).length, 0, 'no temp files left in real target dir');

    await symlink('../dangling-dir/created.txt', join(symDir, 'dangling.txt'));
    await files.write(11, workdir, 'sym/dangling.txt', Buffer.from('created-through-dangling'));
    assert((await lstat(join(symDir, 'dangling.txt'))).isSymbolicLink(), 'dangling symlink remains a symlink');
    assertEqual(await readFile(join(fixture.work, 'dangling-dir/created.txt'), 'utf8'), 'created-through-dangling', 'dangling symlink target created');

    await symlink('loop-b', join(symDir, 'loop-a'));
    await symlink('loop-a', join(symDir, 'loop-b'));
    await assertRejects(() => files.write(11, workdir, 'sym/loop-a', Buffer.from('nope')), 'symlink loop is rejected');
    assert((await lstat(join(symDir, 'loop-a'))).isSymbolicLink(), 'symlink loop stays untouched');

    // 6. Special characters in path (spaces, single quotes, $, CJK)
    const specialRel = `dir with 'quotes' & 空间/file 'a''b' $var.txt`;
    const specialPayload = Buffer.from(`special-${'z'.repeat(18 * 1024)}`);
    await files.write(11, workdir, specialRel, specialPayload);
    assert(Buffer.compare(await readFile(join(fixture.work, specialRel)), specialPayload) === 0, 'special-character path round-trips across chunks');
    assertEqual((await listTempArtifacts(join(fixture.work, `dir with 'quotes' & 空间`))).length, 0, 'no temp files left in special-character dir');
  } finally {
    await pool.shutdown(5000);
    fixture.stop();
  }
});

h.test('mid-transfer SSH disconnect over a real sshd preserves the original file without reconnecting', async () => {
  if (!existsSync(sshFixtureBinary) || !existsSync(addonPath)) { h.info('remote-workspace', 'ssh fixture or native addon missing; skipped'); return; }
  const fixture = await startSshd();
  const challenges: string[] = [];
  const holder: { pool: SshConnectionPool | null } = { pool: null };
  const pool = poolFor(fixture.home, challenge => { challenges.push(challenge.prompt); holder.pool?.answerPrompt(12, challenge.requestId, 'fixture-password'); });
  holder.pool = pool;
  pool.attachOwner(12);
  const workdir = { target: { host: '127.0.0.1', user: 'fixture', port: fixture.port }, path: fixture.work };
  const targetFile = join(fixture.work, 'important.dat');
  await writeFile(targetFile, 'original-content-must-survive');
  try {
    // Establish initial authenticated connection before intercepting chunk 2.
    const bootstrap = new SshFileService({ pool });
    assertEqual((await bootstrap.read(12, workdir, 'important.dat')).content.toString('utf8'), 'original-content-must-survive', 'initial connection established');
    const initialChallenges = challenges.length;

    let writeExecCount = 0;
    const wrappedPool = {
      execute: async (senderId: number, target: typeof workdir.target, command: string, deadlineMs?: number) => {
        writeExecCount += 1;
        if (writeExecCount === 2) {
          fixture.stop();
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        return pool.execute(senderId, target, command, deadlineMs);
      },
      executeIfConnected: (senderId: number, target: typeof workdir.target, command: string, deadlineMs?: number) =>
        pool.executeIfConnected(senderId, target, command, deadlineMs),
    } as unknown as SshConnectionPool;

    const files = new SshFileService({ pool: wrappedPool });
    const bigPayload = Buffer.alloc(45 * 1024, 0x42);
    await assertRejects(() => files.write(12, workdir, 'important.dat', bigPayload), 'write fails when sshd drops mid-transfer');
    assertEqual(await readFile(targetFile, 'utf8'), 'original-content-must-survive', 'original target file is untouched after disconnect');
    assertEqual(challenges.length, initialChallenges, 'disconnect cleanup does not reconnect or prompt for credentials');
    assertEqual(await pool.executeIfConnected(12, workdir.target, 'true'), null, 'executeIfConnected refuses to reconnect on closed transport');
  } finally {
    await pool.shutdown(5000);
    fixture.stop();
  }
});

h.test('dynamic command budgeting, round-trip counts, size verification, live cleanup, disconnect isolation, and concurrent writes', async () => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'klaus-ssh-atomic-unit-')); roots.push(root);
  const workdir = { target: { host: 'unit.example', user: 'u', port: 22 }, path: root };

  type Interceptor = (command: string, index: number) => Promise<SshResult | null> | SshResult | null;
  function createMockPool(intercept?: Interceptor) {
    const commands: string[] = [];
    const cleanups: string[] = [];
    let connected = true;
    const pool = {
      execute: async (_senderId: number, _target: typeof workdir.target, command: string): Promise<SshResult> => {
        if (!connected) throw new Error('UNEXPECTED_RECONNECT');
        const idx = commands.length;
        commands.push(command);
        assert(Buffer.byteLength(command, 'utf8') <= 32_768, `command #${idx} exceeds 32768 bytes (${Buffer.byteLength(command, 'utf8')})`);
        if (intercept) {
          const override = await intercept(command, idx);
          if (override) return override;
        }
        return runLocalSh(command);
      },
      executeIfConnected: async (_senderId: number, _target: typeof workdir.target, command: string): Promise<SshResult | null> => {
        if (!connected) return null;
        cleanups.push(command);
        assert(Buffer.byteLength(command, 'utf8') <= 32_768, `cleanup command exceeds 32768 bytes`);
        return runLocalSh(command);
      },
    } as unknown as SshConnectionPool;
    return { pool, commands, cleanups, disconnect: () => { connected = false; } };
  }

  // 1. Round-trip counts: 0-byte (1 RT, no base64 -d), single-chunk (1 RT), multi-chunk (3 RT for 40 KiB)
  {
    const m0 = createMockPool();
    await new SshFileService({ pool: m0.pool }).write(1, workdir, 'rt/empty.txt', Buffer.alloc(0));
    assertEqual(m0.commands.length, 1, '0-byte write takes 1 round trip');
    assert(!m0.commands[0]!.includes('base64 -d'), '0-byte write skips base64 -d');

    const m1 = createMockPool();
    await new SshFileService({ pool: m1.pool }).write(1, workdir, 'rt/small.txt', Buffer.alloc(10 * 1024, 0x61));
    assertEqual(m1.commands.length, 1, 'single-chunk write takes 1 round trip');

    const m3 = createMockPool();
    const fortyK = Buffer.alloc(40 * 1024, 0x63);
    await new SshFileService({ pool: m3.pool }).write(1, workdir, 'rt/multi.bin', fortyK);
    assertEqual(m3.commands.length, 3, '40 KiB multi-chunk write folds commit into final chunk (3 round trips)');
    assert(Buffer.compare(await readFile(join(root, 'rt/multi.bin')), fortyK) === 0, '40 KiB content matches');
  }

  // 2. Dynamic command length budget with long quoted paths
  {
    // Real filesystem path with spaces and heavy single-quoting (within macOS PATH_MAX)
    const m = createMockPool();
    const quotedSegment = `seg 'a''b''c' `.repeat(8).trim();
    const segments = Array.from({ length: 5 }, (_, idx) => `${quotedSegment}-${idx}`);
    const longRel = `${segments.join('/')}/final 'quoted' file.txt`;
    const payload = Buffer.from(`long-path-${'q'.repeat(34 * 1024)}`);
    await new SshFileService({ pool: m.pool }).write(1, workdir, longRel, payload);
    assert(m.commands.length >= 3, 'long path splits cleanly into multiple budgeted chunks');
    assert(Buffer.compare(await readFile(join(root, longRel)), payload) === 0, 'long quoted path content matches');
    assertEqual((await listTempArtifacts(join(root, segments.join('/')))).length, 0, 'no temp files left in long path dir');

    // Extreme 4,000-byte single-quote-heavy path (~15.5 KiB after shell quoting) that
    // forces dynamic chunk sizing well below 20,000 chars to stay <= 32,768 bytes.
    const extremePath = `${workdir.path}/${"'".repeat(3800)}/file.txt`;
    const extremePayload = Buffer.alloc(50 * 1024, 0x71);
    const extremeCommands: string[] = [];
    const decodedChunks: Buffer[] = [];
    const extremePool = {
      execute: async (_senderId: number, _target: typeof workdir.target, command: string): Promise<SshResult> => {
        extremeCommands.push(command);
        assert(Buffer.byteLength(command, 'utf8') <= 32_768, `extreme command exceeds 32768 bytes (${Buffer.byteLength(command, 'utf8')})`);
        const b64Match = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/u.exec(command);
        if (b64Match) {
          assert(b64Match[1]!.length < 20_000, 'dynamic budget shrinks base64 chunk below default 20,000 chars');
          decodedChunks.push(Buffer.from(b64Match[1]!, 'base64'));
        } else {
          assert(command.includes('mv -f -- "$tmp" "$t"'), 'a chunkless command is only the final commit step');
        }
        const stdout = extremeCommands.length === 1
          ? Buffer.from(`${extremePath}\0${extremePath.replace(/\/file\.txt$/u, '/.file.txt.klaus-tmp.0123456789abcdef')}`, 'utf8')
          : Buffer.alloc(0);
        return { stdout, stderr: Buffer.alloc(0), exitCode: 0, signal: null, outputComplete: true };
      },
      executeIfConnected: async () => null,
    } as unknown as SshConnectionPool;
    await new SshFileService({ pool: extremePool }).write(1, workdir, extremePath, extremePayload);
    assert(extremeCommands.length >= 5, 'shrunk dynamic chunks split across more commands than fixed 20000-char chunking');
    assert(Buffer.compare(Buffer.concat(decodedChunks), extremePayload) === 0, 'dynamically budgeted chunks reassemble to exact bytes');

    // Path whose quoted form alone exceeds 32,768 bytes is refused up front with BAD_REQUEST
    const mTooLong = createMockPool();
    const impossible = `${"'".repeat(8500)}/file.txt`;
    const err = await assertRejects(
      () => new SshFileService({ pool: mTooLong.pool }).write(1, workdir, impossible, Buffer.from('x')),
      'overlong quoted path rejected',
    );
    assert(err instanceof IpcHandlerError && err.code === 'BAD_REQUEST', 'overlong path throws BAD_REQUEST');
    assertEqual(mTooLong.commands.length, 0, 'overlong path issues zero remote commands');
  }

  // 3. Mid-transfer remote error while connection stays alive: original intact + temp file cleaned via executeIfConnected
  {
    const failDir = join(root, 'mid-fail');
    await mkdir(failDir, { recursive: true });
    await writeFile(join(failDir, 'keep.txt'), 'keep-intact');
    const m = createMockPool((_cmd, idx) => idx === 1
      ? { stdout: Buffer.alloc(0), stderr: Buffer.from('No space left on device\n'), exitCode: 1, signal: null, outputComplete: true }
      : null);
    const err = await assertRejects(
      () => new SshFileService({ pool: m.pool }).write(1, workdir, 'mid-fail/keep.txt', Buffer.alloc(40 * 1024, 0x41)),
      'middle-chunk failure rejects',
    );
    assert(err instanceof IpcHandlerError && err.code === 'REMOTE_COMMAND_FAILED', 'remote failure preserves REMOTE_COMMAND_FAILED');
    assertEqual(await readFile(join(failDir, 'keep.txt'), 'utf8'), 'keep-intact', 'original file preserved after middle-chunk error');
    assertEqual(m.cleanups.length, 1, 'live connection triggers best-effort temp cleanup');
    assertEqual((await listTempArtifacts(failDir)).length, 0, 'temp file removed from disk after live failure');
  }

  // 4. Size mismatch caught by wc -c before mv -f: original intact + temp file cleaned
  {
    const mismatchDir = join(root, 'mismatch');
    await mkdir(mismatchDir, { recursive: true });
    await writeFile(join(mismatchDir, 'verified.txt'), 'verified-original');
    const m = createMockPool(async (_cmd, idx) => {
      if (idx === 2) {
        const temps = await listTempArtifacts(mismatchDir);
        assertEqual(temps.length, 1, 'staged temp file exists before final chunk');
        const tmpPath = join(mismatchDir, temps[0]!);
        const current = await readFile(tmpPath);
        await writeFile(tmpPath, current.subarray(0, current.length - 10));
      }
      return null;
    });
    const err = await assertRejects(
      () => new SshFileService({ pool: m.pool }).write(1, workdir, 'mismatch/verified.txt', Buffer.alloc(40 * 1024, 0x44)),
      'size mismatch rejects',
    );
    assert(err instanceof IpcHandlerError && err.code === 'REMOTE_COMMAND_FAILED' && err.message.includes('size mismatch'), 'wc -c mismatch reported clearly');
    assertEqual(await readFile(join(mismatchDir, 'verified.txt'), 'utf8'), 'verified-original', 'original file preserved on size mismatch');
    assertEqual((await listTempArtifacts(mismatchDir)).length, 0, 'temp file cleaned up on size mismatch');
  }

  // 5. Mid-transfer disconnect: original intact + zero reconnect / zero executeIfConnected calls
  {
    const dropDir = join(root, 'drop');
    await mkdir(dropDir, { recursive: true });
    await writeFile(join(dropDir, 'disconnect.txt'), 'survive-disconnect');
    const m = createMockPool((_cmd, idx) => {
      if (idx === 1) {
        m.disconnect();
        throw new Error('SSH_OPERATION_OUTCOME_UNKNOWN');
      }
      return null;
    });
    const err = await assertRejects(
      () => new SshFileService({ pool: m.pool }).write(1, workdir, 'drop/disconnect.txt', Buffer.alloc(40 * 1024, 0x45)),
      'disconnect rejects',
    );
    assert(err instanceof Error && err.message === 'SSH_OPERATION_OUTCOME_UNKNOWN', 'original transport error preserved');
    assertEqual(await readFile(join(dropDir, 'disconnect.txt'), 'utf8'), 'survive-disconnect', 'original file preserved on transport disconnect');
    assertEqual(m.commands.length, 2, 'no further execute calls after disconnect');
    assertEqual(m.cleanups.length, 0, 'no cleanup or reconnect attempted after transport disconnect');
  }

  // 6. Concurrent multi-chunk writes to the same file never interleave bytes and leave no temp files
  {
    const concDir = join(root, 'concurrent');
    await mkdir(concDir, { recursive: true });
    const m = createMockPool();
    const service = new SshFileService({ pool: m.pool });
    const payloadA = Buffer.alloc(36 * 1024, 0x41);
    const payloadB = Buffer.alloc(36 * 1024, 0x42);
    await Promise.all([
      service.write(1, workdir, 'concurrent/shared.bin', payloadA),
      service.write(1, workdir, 'concurrent/shared.bin', payloadB),
    ]);
    const actual = await readFile(join(concDir, 'shared.bin'));
    assert(Buffer.compare(actual, payloadA) === 0 || Buffer.compare(actual, payloadB) === 0, 'concurrent writes produce one complete uncorrupted file');
    assertEqual((await listTempArtifacts(concDir)).length, 0, 'no temp files left after concurrent writes');
  }
});

void (async () => {
  const failed = await h.finish(join(__dirname, 'remote-workspace-result.json'), 'remote-workspace');
  for (const root of roots) await rm(root, { recursive: true, force: true });
  process.exit(failed);
})();
