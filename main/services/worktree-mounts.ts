import { lstat, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const refusal = 'Cannot safely remove this managed worktree. Check the path and manually unmount any volumes in or on it before retrying.';

/** Mount IDs, unlike device numbers, distinguish a bind mount from its source. */
export function assertNoLinuxMount(root: string, table: Buffer): void {
  // Compare raw pathname bytes. mountinfo escapes whitespace and backslashes in field five.
  const path = Buffer.from(root).toString('latin1');
  const records = table.toString('latin1');
  if (!records.endsWith('\n')) throw new Error(refusal);
  for (const line of records.slice(0, -1).split('\n')) {
    const fields = line.split(' '), target = fields[4];
    if (!target?.startsWith('/') || fields.length < 10 || fields.indexOf('-', 6) < 6 || /\\(?!040|011|012|134)/.test(target)) {
      throw new Error(refusal);
    }
    const mount = target.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (mount === path || mount.startsWith(path + '/')) throw new Error(refusal);
  }
}

async function checkDirectories(root: string, device: bigint): Promise<void> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const pending = [root];
  while (pending.length) {
    const path = pending.pop()!;
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.dev !== device) throw new Error(refusal);
    // A volume reparse point can appear as a directory in the Windows filesystem API.
    if (process.platform === 'win32' && await realpath(path) !== path) throw new Error(refusal);
    for (const entry of await readdir(path, { withFileTypes: true, encoding: 'buffer' })) {
      if (!entry.isDirectory() && !(process.platform === 'win32' && entry.isSymbolicLink())) continue;
      const name = decoder.decode(entry.name);
      const child = join(path, name);
      if (entry.isDirectory()) pending.push(child);
      else {
        // A Windows junction uses an absolute substitute name. Never traverse a link.
        if (isAbsolute(await readlink(child))) throw new Error(refusal);
      }
    }
  }
}

/** Check the exact physical path that will be handed to Git, including the root itself. */
export async function assertUnmounted(path: string, expected: string, scope: 'root' | 'tree' = 'tree'): Promise<void> {
  try {
    // lstat follows a final symlink when the argument ends in a separator.
    const candidate = resolve(path);
    if (!isAbsolute(path) || !(await lstat(candidate)).isDirectory()) throw new Error(refusal);
    const root = await realpath(candidate);
    if (root !== expected || root === dirname(root)) throw new Error(refusal);
    const parent = await stat(dirname(root), { bigint: true });
    const initial = await lstat(root, { bigint: true });
    if (!initial.isDirectory() || initial.dev !== parent.dev) throw new Error(refusal);
    if (process.platform === 'linux') assertNoLinuxMount(root, await readFile('/proc/self/mountinfo'));
    else if (scope === 'tree') await checkDirectories(root, parent.dev);
    const final = await lstat(candidate, { bigint: true });
    if (!final.isDirectory() || final.dev !== initial.dev || final.ino !== initial.ino || await realpath(path) !== root) throw new Error(refusal);
  } catch (cause) {
    throw new Error(refusal, { cause });
  }
}
