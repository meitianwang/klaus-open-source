import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileAlias, retargetFile } from './file-alias-fixture';
import { createHash } from 'node:crypto';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerDocumentHandlers } from '../main/ipc/handlers/documents';
import type { Json } from '../main/ipc/contract';
import { object } from '../main/services/service-types';
import { Harness, assert, assertDeepEqual, assertEqual, assertRejects, waitFor } from './harness';

const h = new Harness(), roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'klaus-documents-')); roots.push(root);
  await mkdir(join(root, 'outside'));
  const opened: string[] = [], previews: string[] = [], names: string[] = [], registry = new ChannelRegistry();
  let chosen: string | undefined, openerError = false, select: (() => Promise<string | undefined>) | undefined;
  const service = registerDocumentHandlers(registry, { configRoot: root, withFiles: async (_paths, work) => work(),
    openPath: async path => { if (openerError) throw new Error('OS opener failed'); opened.push(path); },
    openMemoryWindow: async path => { previews.push(path); },
    chooseSpecExportPath: async name => { names.push(name); return select ? select() : chosen; },
  });
  const invoke = async (channel: string, payload?: Json): Promise<Record<string, Json>> => object(await registry.lookup(channel)!({ role: 'main', senderId: 1, channel, args: payload ? [payload] : [] }));
  return { root, service, registry, invoke, opened, previews, names,
    choose: (path?: string) => { chosen = path; }, failOpener: () => { openerError = true; },
    holdDialog: (callback: () => Promise<string | undefined>) => { select = callback; } };
}
h.test('memory readers preserve committed relative absolute and bounded preview shapes', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'agent-memory')); await writeFile(join(f.root, 'agent-memory/test.md'), 'hello!');
    const vector = JSON.parse(await readFile(join(__dirname, '../../contracts/vectors/memory-pane-vectors.json'), 'utf8')).reads;
    const shape = (row: Record<string, Json>) => typeof row.content === 'string' ? { ...row, content: `len:${row.content.length}` } : row;
    assertDeepEqual(shape(await f.invoke('memory:read-file', {relPath:'agent-memory/test.md'})), vector.relative, 'relative vector');
    assertDeepEqual(shape(await f.invoke('memory:read-file', {filePath:join(f.root,'agent-memory/test.md')})), vector.absolute, 'preview window filePath vector');
    await writeFile(join(f.root, 'agent-memory/large.md'), 'a'.repeat(307200));
    assertDeepEqual(shape(await f.invoke('memory:read-file', {relPath:'agent-memory/large.md'})), vector.truncated, 'bounded vector');
    for (const [name, relPath] of [['empty',''],['nul','a\0b'],['traversal','agent-memory/../../outside'],['outside-root','settings.db']] as const)
      assertDeepEqual(await f.invoke('memory:read-file',{relPath}),vector[name],name);
    assertDeepEqual(await f.invoke('memory:read-file',{relPath:'agent-memory'}),vector.directory,'directory vector');
    const missing = await f.invoke('memory:read-file',{relPath:'agent-memory/gone.md'});
    const expectedError = vector.missing.error.replace('<ROOT>/agent-memory/gone.md', join(f.root, 'agent-memory', 'gone.md'));
    assertDeepEqual(missing, { ...vector.missing, error: expectedError }, 'missing stat error vector');
  } finally { await f.service.close(); }
});
h.test('memory index readers measure MEMORY.md by UTF-8 bytes and line count without altering topic files', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'agent-memory'), { recursive: true });
    await mkdir(join(f.root, 'projects/demo/memory'), { recursive: true });

    const exact200Lines = Array.from({ length: 200 }, (_, i) => `- [item-${i}](item-${i}.md)`).join('\n');
    await writeFile(join(f.root, 'agent-memory/MEMORY.md'), exact200Lines, 'utf8');
    const withinResp = await f.invoke('memory:read-file', { relPath: 'agent-memory/MEMORY.md' });
    assertEqual(withinResp.ok, true, 'within-budget MEMORY.md read ok');
    assertDeepEqual(withinResp.indexBudget, {
      lineCount: 200,
      maxLines: 200,
      byteCount: Buffer.byteLength(exact200Lines, 'utf8'),
      maxBytes: 25000,
      lineExceeded: false,
      byteExceeded: false,
      exceeded: false,
    }, '200 lines within 25KB stays unflagged');

    // 9,000 Chinese characters: UTF-16 length is 9,000 (< 25,000), 1 line (<= 200),
    // yet UTF-8 byte count is 27,000 (> 25,000).
    const multibyteIndex = '记'.repeat(9000);
    assert(multibyteIndex.length < 25000, 'UTF-16 code units are below 25000');
    await writeFile(join(f.root, 'agent-memory/MEMORY.md'), multibyteIndex, 'utf8');
    const multibyteResp = await f.invoke('memory:read-file', { relPath: 'agent-memory/MEMORY.md' });
    assertDeepEqual(multibyteResp.indexBudget, {
      lineCount: 1,
      maxLines: 200,
      byteCount: 27000,
      maxBytes: 25000,
      lineExceeded: false,
      byteExceeded: true,
      exceeded: true,
    }, 'multibyte UTF-8 overflow triggers byteExceeded');

    const over200Lines = Array.from({ length: 201 }, (_, i) => `line-${i}`).join('\n');
    await writeFile(join(f.root, 'projects/demo/memory/MEMORY.md'), over200Lines, 'utf8');
    const linesResp = await f.invoke('memory:read-file', { relPath: 'projects/demo/memory/MEMORY.md' });
    assertDeepEqual(linesResp.indexBudget, {
      lineCount: 201,
      maxLines: 200,
      byteCount: Buffer.byteLength(over200Lines, 'utf8'),
      maxBytes: 25000,
      lineExceeded: true,
      byteExceeded: false,
      exceeded: true,
    }, '201 lines triggers lineExceeded');

    await writeFile(join(f.root, 'agent-memory/topic.md'), multibyteIndex, 'utf8');
    const topicResp = await f.invoke('memory:read-file', { relPath: 'agent-memory/topic.md' });
    assertEqual(topicResp.indexBudget, undefined, 'topic markdown files omit indexBudget');
  } finally { await f.service.close(); }
});
h.test('memory preview uses its canonical path and refuses a symlink out of its owned roots', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'projects/legacy/memory'),{recursive:true}); await writeFile(join(f.root,'projects/legacy/memory/m.md'),'legacy');
    assertEqual((await f.invoke('memory:open-window',{filePath:join(f.root,'projects/legacy/memory/m.md')})).ok,true,'real preview opened');
    assertEqual((await f.invoke('memory:read-file', { relPath: 'projects/legacy/memory/m.md', includePath: true })).filePath,
      await realpath(join(f.root, 'projects/legacy/memory/m.md')), 'canonical preview path returned');
    assertEqual((await f.invoke('memory:read-file', { relPath: 'projects/uninitialized-project/memory/MEMORY.md' })).error,
      'path-escape', 'uninitialized project refused');
    assertEqual((await f.invoke('memory:read-file',{filePath:f.previews[0]!})).content,'legacy','canonical path stays readable by preview role');
    const secret = join(f.root, 'outside', 'private.md');
    await writeFile(secret, 'not memory');
    const escape = fileAlias(secret, join(f.root, 'projects/legacy/memory/escape.md'));
    const relPath = relative(f.root, escape).split(sep).join('/');
    assertEqual((await f.invoke('memory:read-file', { relPath })).error, 'path-escape', 'memory escape refused');
    assertEqual((await f.invoke('memory:reveal')).dir,f.root,'directory reveal'); f.failOpener();
    assertEqual((await f.invoke('memory:reveal')).ok,false,'OS failure is visible');
  } finally { await f.service.close(); }
});
h.test('Spec read and open share the existing document scope and exact content revision', async () => {
  const f = await fixture();
  try {
    const plans = join(f.root,'plans'); await mkdir(plans);
    const path = join(plans,'plan.md'), content = '\ufeff# Plan\r\nLiteral \u4e2d\u6587\n'; await writeFile(path,content);
    assertDeepEqual(await f.invoke('spec:read-doc',{path}),{content,revision:createHash('sha256').update(content).digest('hex')},'BOM newlines and revision preserved');
    assertEqual((await f.invoke('spec:open-doc',{path})).ok,true,'approved document opens'); assertEqual(f.opened[0],await realpath(path),'actual path');
    const project = join(f.root,'workspace/.klaus/specs'); await mkdir(project,{recursive:true}); await writeFile(join(project,'p.md'),'project');
    assertEqual((await f.invoke('spec:read-doc',{path:join(project,'p.md')})).content,'project','project spec');
    const outside = join(f.root, 'outside', 'outside.md');
    await writeFile(outside, 'outside');
    for (const invalid of [outside, join(plans, 'missing.md'), 'plans/plan.md']) {
      assert(typeof (await f.invoke('spec:read-doc',{path:invalid})).error==='string','bad read refused');
      assertEqual((await f.invoke('spec:open-doc',{path:invalid})).ok,false,'same bad open refused');
    }
    await writeFile(join(plans,'invalid.md'),Buffer.from([0xff]));
    assert(typeof (await f.invoke('spec:read-doc',{path:join(plans,'invalid.md')})).error==='string','invalid UTF8 is not substituted');

    // Keep the immediate parent named plans so the realpath check must reject the escape.
    const escape = join(plans, 'escape.md');
    await writeFile(escape, 'owned');
    assertEqual((await f.invoke('spec:read-doc', { path: escape })).content, 'owned', 'original plan is allowed');
    retargetFile(escape, outside, join(f.root, 'redirected-plans'));
    const error = 'spec path escapes its document directory';
    assertDeepEqual(await f.invoke('spec:read-doc', { path: escape }), { error }, 'redirected read refused');
    assertDeepEqual(await f.invoke('spec:open-doc', { path: escape }), { ok: false, error }, 'redirected open refused');
    assertEqual(f.opened.length, 1, 'only the approved document reached the OS');
  } finally { await f.service.close(); }
});
h.test('Spec export writes only the chosen complete file and cancellation preserves existing bytes', async () => {
  const f = await fixture();
  try {
    const path = join(f.root,'chosen.md'); await writeFile(path,'original');
    assertDeepEqual(await f.invoke('spec:save-doc',{content:'new',name:'../../draft'}),{ok:false,canceled:true},'cancelled selection');
    assertEqual(await readFile(path,'utf8'),'original','cancel preserves file');
    f.choose(path); assertDeepEqual(await f.invoke('spec:save-doc',{content:'# Exact\n',name:'../../draft'}),{ok:true,path},'selected export');
    assertEqual(await readFile(path,'utf8'),'# Exact\n','complete bytes'); assert(f.names.every(name=>name==='draft.md'),'sanitized basename');
    assertEqual((await readdir(f.root)).filter(name=>name.startsWith('.klaus-spec-')).length,0,'no staging files remain');
  } finally { await f.service.close(); }
});
h.test('closing during a native save choice cannot write a late result or claim complete drainage', async () => {
  const f = await fixture(); let release!: (path:string)=>void;
  f.holdDialog(()=>new Promise(resolve=>{release=resolve;}));
  const pending = f.invoke('spec:save-doc',{content:'must not be written'});
  await waitFor(()=>!!release,1000,'save choice pending');
  await assertRejects(()=>f.service.close(5),'unanswered native dialog is incomplete');
  const path=join(f.root,'late.md'); release(path);
  assertEqual((await pending).ok,false,'late answer is cancelled');
  await assertRejects(()=>readFile(path),'no late write'); await f.service.close();
  await assertRejects(()=>f.invoke('memory:reveal'),'closed service refuses new work');
});
void h.finish(join(__dirname,'documents-result.json'),'documents').then(async code=>{
  for(const root of roots) await rm(root,{recursive:true,force:true}); process.exitCode=code;
});
