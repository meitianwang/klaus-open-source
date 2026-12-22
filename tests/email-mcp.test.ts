import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mcpConfigurationFixture } from './mcp-configuration';
import { mkdir, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import iconv from 'iconv-lite';
import { emailSettings } from '../shared/email-presets';
import { requiresConfirmation } from '../shared/connector-confirmation';

const address = 'user@example.com';
const serverFile = 'email-mcp.cjs';
const gbk = (text: string) => iconv.encode(text, 'gbk').toString('base64');
const header = (text: string) => `=?GBK?B?${gbk(text)}?=`;
const mail = [
  `Subject: ${header('测试邮件')}`, `From: ${address}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=parts', '',
  '--parts', 'Content-Type: text/plain; charset=gb18030', 'Content-Transfer-Encoding: base64', '', gbk('中文正文'),
  '--parts', 'Content-Type: text/plain; charset=gbk', `Content-Disposition: attachment; filename="${header('资料.txt')}"`,
  'Content-Transfer-Encoding: base64', '', gbk('附件预览'), '--parts--', '',
].join('\r\n');
const envelope = `("Mon, 1 Jun 2026 10:00:00 +0000" "${header('测试邮件')}" ((NIL NIL "user" "example.com")) NIL NIL NIL NIL NIL NIL "<id@example.com>")`;
const caps = 'IMAP4rev1 ID UIDPLUS MOVE SPECIAL-USE LITERAL+';
const folders = ['* LIST (\\Inbox) "/" "INBOX"', '* LIST (\\Drafts) "/" "&g0l6P3ux-"', '* LIST (\\Trash) "/" "Bin"'];
const structure = '(("TEXT" "PLAIN" ("CHARSET" "GBK") NIL NIL "8BIT" 40 1)("APPLICATION" "PDF" NIL NIL NIL "BASE64" 9000000 NIL ("ATTACHMENT" ("FILENAME" "file.pdf"))) "MIXED")';

test('presets infer secure endpoints without guessing an unknown domain', () => {
  for (const domain of ['qq.com', '163.com', '126.com', 'yeah.net', 'gmail.com', 'aliyun.com']) {
    const cfg = emailSettings({ EMAIL_ADDRESS: 'user@' + domain });
    assert.deepEqual([cfg.EMAIL_IMAP_HOST, cfg.EMAIL_SMTP_HOST, cfg.EMAIL_IMAP_PORT, cfg.EMAIL_SMTP_PORT], ['imap.' + domain, 'smtp.' + domain, '993', '465']);
  }
  for (const [provider, host] of [['aliyun', 'qiye.aliyun.com'], ['tencent', 'exmail.qq.com']]) {
    const cfg = emailSettings({ EMAIL_ADDRESS: address, EMAIL_PROVIDER: provider });
    assert.equal(cfg.EMAIL_IMAP_HOST, 'imap.' + host); assert.equal(cfg.EMAIL_SMTP_HOST, 'smtp.' + host);
  }
  assert.throws(() => emailSettings({ EMAIL_ADDRESS: address }));
  assert.throws(() => emailSettings({ EMAIL_ADDRESS: address, EMAIL_PROVIDER: 'custom', EMAIL_IMAP_HOST: 'localhost', EMAIL_IMAP_PORT: '65536' }));
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const info = server.address(); assert(info && typeof info !== 'string'); return String(info.port);
}

test('standalone TLS IMAP and SMTP: ID, unread counts, search, bounded MIME, remote draft, send and move', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'email-stdio-'));
  const certFile = resolve('tests/fixtures/system-trust/localhost-test.crt');
  const tls = { cert: await readFile(certFile), key: await readFile(resolve('tests/fixtures/system-trust/localhost-test.key')) };
  const commands: string[] = [], drafts: string[] = [], deliveries: string[] = [];
  let smtpConnections = 0, idCount = 0, logins = 0, moves = 0, fullReads = 0;
  const sockets = new Set<TLSSocket>();
  const lines = (socket: TLSSocket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => socket.destroy());
    return createInterface({ input: socket, crlfDelay: Infinity });
  };
  const imap = createServer(tls, socket => {
    const write = (s: string) => socket.write(s + '\r\n');
    let appendTag = '', literal = '', remaining = 0, identified = false, authenticated = false;
    write('* OK ready');
    lines(socket).on('line', line => {
      if (appendTag) {
        if (remaining > 0) { literal += line + '\r\n'; remaining -= Buffer.byteLength(line) + 2; if (remaining >= 0) return; }
        drafts.push(literal); write(appendTag + ' OK [APPENDUID 1 43] saved'); appendTag = ''; return;
      }
      const [tag, verb] = line.split(' ');
      const op = verb === 'UID' ? line.split(' ')[2] : verb;
      commands.push(op === 'LOGIN' ? 'LOGIN' : line);
      switch (op) {
        case 'CAPABILITY': write('* CAPABILITY ' + caps); break;
        case 'ID': identified = /"name" "Klaus"/i.test(line); if (identified && !authenticated) idCount++; write('* ID NIL'); break;
        case 'LOGIN': if (!identified) { write(tag + ' NO Unsafe Login'); return; } logins++; authenticated = true; break;
        case 'LIST':
          if (line.endsWith('"" ""')) write('* LIST (\\Noselect) "/" ""');
          else for (const f of folders) write(f);
          break;
        case 'LSUB': for (const f of folders) write(f.replace('LIST', 'LSUB')); break;
        case 'STATUS': write(`* STATUS ${line.split(' ')[2]} (UNSEEN 3)`); break;
        case 'EXAMINE': case 'SELECT': write('* FLAGS (\\Seen \\Draft)'); write('* 2 EXISTS'); write('* OK [UIDVALIDITY 1] valid'); break;
        case 'SEARCH': write('* SEARCH 41 42'); break;
        case 'FETCH': {
          const large = /FETCH 41 /.test(line);
          if (/BODY\.PEEK\[\]/i.test(line)) {
            fullReads++; write(`* 2 FETCH (UID 42 BODY[]<0> {${mail.length}}\r\n${mail})`);
          } else if (/BODY\.PEEK\[1\]/i.test(line)) {
            const bytes = iconv.encode('大邮件正文', 'gbk'); write(`* 1 FETCH (UID 41 BODY[1]<0> {${bytes.length}}`); socket.write(bytes); write(')');
          } else write(`* ${large ? '1' : '2'} FETCH (UID ${large ? '41' : '42'} FLAGS () RFC822.SIZE ${large ? 9000040 : mail.length} ENVELOPE ${envelope} BODYSTRUCTURE ${structure})`);
          break;
        }
        case 'APPEND': appendTag = tag!; remaining = Number(/\{(\d+)\+?\}/.exec(line)?.[1]); if (!line.endsWith('+}')) write('+ ready'); return;
        case 'MOVE': moves++; write('* 2 EXPUNGE'); break;
        case 'LOGOUT': write('* BYE done'); break;
        default: write(tag + ' BAD unsupported'); return;
      }
      write(tag + ' OK completed');
    });
  });
  const smtp = createServer(tls, socket => {
    smtpConnections++;
    let data = false, body = '';
    socket.write('220 localhost ESMTP\r\n');
    lines(socket).on('line', line => {
      if (data) {
        if (line !== '.') { body += line + '\n'; return; }
        data = false; deliveries.push(body); socket.write('250 delivered\r\n'); return;
      }
      if (line.startsWith('EHLO')) socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
      else if (line.startsWith('AUTH PLAIN')) socket.write('235 authenticated\r\n');
      else if (line === 'DATA') { data = true; socket.write('354 continue\r\n'); }
      else if (line === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('250 OK\r\n');
    });
  });
  t.after(async () => { for (const s of sockets) s.destroy(); imap.close(); smtp.close(); await rm(root, { recursive: true, force: true }); });
  const resources = JSON.parse(await readFile('packaging/resources.json', 'utf8'));
  assert(resources.requiredResourceFiles.includes('mcp-servers/' + serverFile));
  await mkdir(join(root, 'mcp-servers'));
  await copyFile(join('resources/mcp-servers', serverFile), join(root, 'mcp-servers', serverFile));
  const { service, values } = mcpConfigurationFixture(root, {}, { resourcesRoot: root });
  t.after(() => service.close());
  const env = {
    EMAIL_ADDRESS: address, EMAIL_AUTH_CODE: 'fixture-value', EMAIL_PROVIDER: 'custom',
    EMAIL_IMAP_HOST: 'localhost', EMAIL_SMTP_HOST: 'localhost', EMAIL_IMAP_PORT: await listen(imap), EMAIL_SMTP_PORT: await listen(smtp),
  };
  const entry = { id: 'email', envKeys: Object.keys(env).map(key => ({ key, secret: key === 'EMAIL_AUTH_CODE' })),
    config: { type: 'stdio', command: '@klaus/runtime-node', args: ['@klaus/mcp-servers/email-mcp.cjs'],
      env: Object.fromEntries(Object.keys(env).map(key => [key, '${' + key + '}'])) } };
  assert.deepEqual(await service.installBuiltin('email', entry, env), { ok: true });
  assert.deepEqual(await service.installBuiltin('email', entry, { EMAIL_AUTH_CODE: '' }), { ok: true });
  assert.equal((await service.installBuiltin('email', entry, { EMAIL_IMAP_HOST: 'example.com' }) as { ok: boolean }).ok, false);
  assert(!JSON.stringify([values(), await service.list(), await readFile(join(root, 'mcp-secrets.bin'), 'utf8'), await service.resolvedServerSet('', undefined, [], false)]).includes('fixture-value'));
  const launch = (await service.resolvedServerSet('')).servers[0]!;
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [join(root, 'mcp-servers', serverFile)]);
  const child = spawn(String(launch.command), launch.args as string[], { cwd: root, env: {
    ...launch.env as Record<string, string>, NODE_EXTRA_CA_CERTS: certFile,
  } });
  t.after(() => { child.kill(); });
  let errors = '', id = 0;
  child.stderr.on('data', data => { errors = (errors + data).slice(-1200); });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n');
    const line = await output.next(); assert(!line.done, errors);
    assert(!line.value.includes('fixture-value')); const reply = JSON.parse(line.value); assert.equal(reply.id, id); return reply.result;
  }
  async function call(name: string, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert(!result.isError, JSON.stringify({ result, commands, errors })); return JSON.parse(result.content[0].text);
  }
  assert.equal((await rpc('initialize', { protocolVersion: '2025-11-25' })).serverInfo.name, 'email');
  const { tools } = await rpc('tools/list'); assert.equal(tools.length, 6);
  for (const { name, annotations } of tools) {
    assert.equal(annotations.readOnlyHint, ['list_folders', 'search_messages', 'read_message'].includes(name));
    assert.equal(annotations.destructiveHint, requiresConfirmation('mcp__email__' + name));
  }
  const listed = await call('list_folders');
  assert(listed.some((row: { folder: string; unread: number; role: string }) => row.folder === '草稿箱' && row.unread === 3 && row.role === '\\Drafts'), JSON.stringify({ listed, commands }));
  const found = await call('search_messages', { keyword: 'test', from: address, unread: true, subject: 'subject', since: '2026-06-01', before: '2026-07-01', limit: 1 });
  assert.equal(found.messages[0].uid, 42); assert.equal(found.more, true); assert.equal(found.messages[0].subject, '测试邮件');
  assert(commands.some(c => /UID SEARCH/.test(c) && ['TEXT', 'FROM', 'SUBJECT', 'UNSEEN', 'SINCE', 'BEFORE'].every(k => c.includes(k))), JSON.stringify(commands));
  assert.equal((await rpc('tools/call', { name: 'search_messages', arguments: { limit: 31 } })).isError, true);
  const read = await call('read_message', { uid: 42 });
  assert.equal(read.subject, '测试邮件'); assert.match(read.text, /中文正文/); assert.equal(read.attachments[0].name, '资料.txt'); assert.equal(read.attachments[0].preview, undefined);
  assert.match((await call('read_message', { uid: 42, attachment: 1 })).attachments[0].preview, /附件预览/);
  const large = await call('read_message', { uid: 41 }); assert.match(large.text, /大邮件正文/); assert.equal(large.attachments[0].size, 9000000); assert.equal(fullReads, 2);
  const compose = { to: address, subject: 'Draft', body: 'Fixture body', inReplyTo: '<id@example.com>' };
  assert.equal((await call('save_draft', compose)).folder, '草稿箱'); assert.equal(smtpConnections, 0);
  assert(commands.some(line => /APPEND .*&g0l6P3ux-.*\\Draft/.test(line))); assert.match(drafts[0]!, /Fixture body/);
  assert.equal((await call('send_message', compose)).sent, true); assert.equal(smtpConnections, 1); assert.equal(deliveries.length, 1);
  assert.match(deliveries[0]!, /In-Reply-To: <id@example.com>/);
  assert.equal((await call('delete_message', { uid: 42 })).moved, true); assert.equal(moves, 1); assert(commands.some(c => /UID MOVE 42 .*Bin/.test(c)));
  assert.equal(logins, 7); assert.equal(idCount, logins); assert(!errors.includes('fixture-value'));
  t.diagnostic(`IMAP ID before LOGIN: ${logins}; full reads: ${fullReads}; APPEND: ${drafts.length}; SMTP after draft: 0; SMTP sends: ${deliveries.length}; moves: ${moves}`);
});
