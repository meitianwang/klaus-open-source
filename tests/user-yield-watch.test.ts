import { strict } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness, waitFor } from './harness';
import {
  ComputerUseUserYieldWatcher,
  USER_YIELD_DEFAULT_GRACE_MS,
  USER_YIELD_DEFAULT_MOVE_THRESHOLD_PX,
  USER_YIELD_WATCH_STARTED_MARKER,
  type UserYieldInputSource,
} from '../main/services/computer-use/user-yield-watch';
import { yieldBarBounds, yieldBarHtml } from '../main/app/computer-use-yield-bar';

const h = new Harness();
const temporary = mkdtempSync(join(tmpdir(), 'klaus-user-yield-watch-'));

function writeFakeWatchScript(body: string): string {
  const path = join(temporary, `watch-${Math.random().toString(36).slice(2)}.cjs`);
  writeFileSync(path, body, 'utf8');
  return path;
}

h.test('user yield watcher parses framed start and physicalInput event, forwards move threshold, and drains on stop', async () => {
  const script = writeFakeWatchScript(`
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let nl = buf.indexOf('\\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\\n');
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.method === 'watchUserYield') {
          process.stderr.write(${JSON.stringify(USER_YIELD_WATCH_STARTED_MARKER + '\\n')});
          if (req.args.moveThresholdPx === 24 && req.args.graceMs === 300) {
            setTimeout(() => {
              process.stdout.write(JSON.stringify({ event: 'physicalInput', source: 'mouse' }) + '\\n');
              process.exit(0);
            }, 30);
          }
        }
      }
    });
  `);
  const events: Array<{ sessionId: string; turnId: string; source: UserYieldInputSource }> = [];
  const watcher = new ComputerUseUserYieldWatcher({
    available: () => true,
    command: { executable: process.execPath, args: [script], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    moveThresholdPx: USER_YIELD_DEFAULT_MOVE_THRESHOLD_PX,
    graceMs: USER_YIELD_DEFAULT_GRACE_MS,
    log: () => {},
    onPhysicalInput: (sessionId, turnId, source) => { events.push({ sessionId, turnId, source }); },
  });
  watcher.ensure('sess-1', 'turn-1');
  await waitFor(() => events.length === 1, 2000, 'user yield event');
  strict.deepEqual(events[0], { sessionId: 'sess-1', turnId: 'turn-1', source: 'mouse' });
  await watcher.close();
});

h.test('user yield watcher degrades cleanly when helper reports unavailable or exits early', async () => {
  const script = writeFakeWatchScript(`
    process.stdin.once('data', () => {
      process.stderr.write(${JSON.stringify(USER_YIELD_WATCH_STARTED_MARKER + '\\n')});
      process.stdout.write(JSON.stringify({ event: 'unavailable', reason: 'Input Monitoring permission missing' }) + '\\n');
      setTimeout(() => process.exit(0), 10);
    });
  `);
  const logs: string[] = [];
  let yielded = 0;
  const watcher = new ComputerUseUserYieldWatcher({
    available: () => true,
    command: { executable: process.execPath, args: [script], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    log: message => { logs.push(message); },
    onPhysicalInput: () => { yielded++; },
  });
  watcher.ensure('sess-1', 'turn-1');
  await waitFor(() => logs.some(line => line.includes('Input Monitoring')), 2000, 'unavailable log');
  strict.equal(yielded, 0);
  await watcher.close();
});

h.test('user yield watcher sends framed stop request and exits cleanly on manual stop', async () => {
  const script = writeFakeWatchScript(`
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let nl = buf.indexOf('\\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\\n');
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.method === 'watchUserYield') {
          process.stderr.write(${JSON.stringify(USER_YIELD_WATCH_STARTED_MARKER + '\\n')});
        } else if (req.stop === true) {
          process.stdout.write(JSON.stringify({ event: 'stopped' }) + '\\n');
          process.exit(0);
        }
      }
    });
  `);
  let yielded = 0;
  const watcher = new ComputerUseUserYieldWatcher({
    available: () => true,
    command: { executable: process.execPath, args: [script], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    log: () => {},
    onPhysicalInput: () => { yielded++; },
  });
  watcher.ensure('sess-2', 'turn-2');
  strict.equal(watcher.watching, true);
  await watcher.stop();
  strict.equal(watcher.watching, false);
  strict.equal(yielded, 0);
});

h.test('yield bar placement and static HTML enforce localized copy, action links, and zero inline scripts', () => {
  const bounds = yieldBarBounds({ x: 100, y: 25, width: 1440, height: 900 });
  strict.equal(bounds.y, 37);
  strict.equal(bounds.x, 100 + Math.round((1440 - bounds.width) / 2));

  const zhHtml = yieldBarHtml('zh');
  strict.match(zhHtml, /已检测到你的操作，已暂停控制/);
  strict.match(zhHtml, /https:\/\/klaus-yield\.invalid\/resume/);
  strict.match(zhHtml, /https:\/\/klaus-yield\.invalid\/stop/);
  strict.doesNotMatch(zhHtml, /<script/i);

  const enHtml = yieldBarHtml('en');
  strict.match(enHtml, /Paused — you have control/);
  strict.match(enHtml, />Resume<\/a>/);
  strict.match(enHtml, />Stop<\/a>/);
  strict.doesNotMatch(enHtml, /<script/i);
});

void h.finish(join(temporary, 'result.json'), 'user-yield-watch').then(code => {
  rmSync(temporary, { recursive: true, force: true });
  process.exit(code);
});
