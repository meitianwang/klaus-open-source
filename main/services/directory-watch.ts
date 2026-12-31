import { watch, watchFile, unwatchFile, type FSWatcher } from 'node:fs';
import { mkdtemp, opendir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// A stalled FSEvents daemon can accept subscriptions without delivering any
// changes. Probe outside the workspace, once per host, without changing user files.
let directoryEvents: Promise<boolean> | undefined;
async function checkDirectoryEvents(): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'directory-events-'));
  let probe: FSWatcher | undefined;
  try {
    let received = false;
    probe = watch(dir, { persistent: false }, () => { received = true; });
    probe.on('error', () => { received = false; });
    for (let i = 0; i < 4 && !received; ++i) {
      await writeFile(join(dir, 'probe'), String(i));
      await delay(200);
    }
    return received;
  } finally {
    probe?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// On Darwin libuv watches individual files through kqueue. Supplement the
// recursive stream for the visible directory only, with bounded descriptors.
export function watchDirectory(root: string, recursive: boolean, listener: (kind: string, file: string | null) => void) {
  const stream = watch(root, { recursive, persistent: false }, listener);
  if (process.platform !== 'darwin') return stream;
  const files = new Map<string, FSWatcher>();
  let closed = false, scanning = false, pending = false, polling = false;
  function detach(name: string) {
    files.get(name)?.close();
    files.delete(name);
  }
  async function scan() {
    if (closed) return;
    if (scanning) { pending = true; return; }
    scanning = true;
    try {
      const dir = await opendir(root);
      let entries = 0;
      for await (const entry of dir) {
        if (closed || ++entries > 256 || files.size >= 64) break;
        const name = entry.name;
        if (!entry.isFile() || files.has(name)) continue;
        try {
          const file = watch(join(root, name), { persistent: false }, kind => {
            if (closed || files.get(name) !== file) return;
            if (kind === 'rename') { detach(name); void scan(); }
            listener(kind, name);
          });
          file.on('error', () => { if (files.get(name) === file) detach(name); });
          files.set(name, file);
        } catch { /* The entry may have been replaced during enumeration. */ }
      }
    } catch { /* The native stream owns root removal and access errors. */ }
    finally {
      scanning = false;
      if (pending) { pending = false; void scan(); }
    }
  }
  function refresh() {
    if (closed) return;
    listener('rename', null);
    void scan();
  }
  directoryEvents ??= checkDirectoryEvents().catch(() => false);
  void directoryEvents.then(healthy => {
    if (closed || healthy) return;
    polling = true;
    watchFile(root, { persistent: false, interval: 500 }, refresh);
    void scan();
  });
  return {
    on: stream.on.bind(stream),
    close() {
      closed = true;
      stream.close();
      if (polling) unwatchFile(root, refresh);
      for (const name of files.keys()) detach(name);
    },
  };
}
