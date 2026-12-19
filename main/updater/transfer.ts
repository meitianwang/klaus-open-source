import { createHash } from 'node:crypto';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { updateUrl, type ElectronRelease, type UpdatePolicy } from './policy';

// Signed content identity survives a refreshed envelope, URL or expiry date.
export function artifactId(release: ElectronRelease): string {
  const { application, version, channel, platform, arch, artifact } = release;
  return createHash('sha256').update(JSON.stringify([
    application, version, channel, platform, arch, artifact.kind, artifact.size, artifact.sha256, artifact.sha512,
  ])).digest('hex');
}

export async function prunePartials(root: string, keep?: string): Promise<void> {
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  for (const name of await readdir(root)) {
    if (/^partial-[a-f0-9]{64}$/.test(name) && name !== keep) await rm(join(root, name), { force: true });
  }
}

interface Transfer {
  file: string;
  artifact: ElectronRelease['artifact'];
  policy: UpdatePolicy;
  fetcher: typeof fetch;
  signal: AbortSignal;
  progress: (bytes: number) => void;
}

/** The caller verifies the entire file against the signed proof before promotion. */
export async function transferArtifact({ file, artifact, policy, fetcher, signal, progress }: Transfer): Promise<void> {
  updateUrl(artifact.url, policy);
  const previous = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error('Update partial is not a regular file');
  const handle = await open(file, previous ? 'r+' : 'wx', 0o600);
  try {
    const stat = await handle.stat();
    if (previous && (previous.ino !== stat.ino || previous.dev !== stat.dev || stat.nlink !== 1)) throw new Error('Update partial changed');
    let offset = stat.size;
    if (offset > artifact.size) { await handle.truncate(0); offset = 0; }
    if (offset) progress(offset);
    if (offset === artifact.size) return;
    // Only one range attempt and at most one fresh request. A full 200 is itself the fallback.
    for (;;) {
      signal.throwIfAborted();
      const response = await fetcher(artifact.url, {
        signal, redirect: 'manual', headers: {
          Accept: 'application/octet-stream', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache',
          ...(offset ? { Range: `bytes=${offset}-` } : {}),
        },
      });
      const encoding = response.headers.get('content-encoding');
      const range = response.headers.get('content-range');
      const length = response.headers.get('content-length');
      const remaining = artifact.size - offset;
      const expectedRange = `bytes ${offset}-${artifact.size - 1}/${artifact.size}`;
      if (offset && (response.status === 416 || (response.status === 206 &&
          (range !== expectedRange || (length !== null && length !== String(remaining)))))) {
        await response.body?.cancel();
        await handle.truncate(0);
        offset = 0;
        progress(0);
        continue;
      }
      const full = response.status === 200 && range === null;
      if ((!full && !(offset && response.status === 206)) || (encoding && encoding !== 'identity') ||
          (full && length !== null && length !== String(artifact.size)) || !response.body) {
        await response.body?.cancel();
        throw new Error(`Invalid update artifact response (HTTP ${response.status})`);
      }
      if (full && offset) {
        await handle.truncate(0);
        offset = 0;
        progress(0);
      }
      const reader = response.body.getReader();
      try {
        for (;;) {
          signal.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          if (offset + chunk.value.length > artifact.size) {
            await handle.truncate(0);
            progress(0);
            throw new Error('Update response exceeds its size limit');
          }
          let written = 0;
          while (written < chunk.value.length) {
            signal.throwIfAborted();
            const result = await handle.write(chunk.value, written, chunk.value.length - written, offset);
            if (!result.bytesWritten) throw new Error('Unable to write update artifact');
            written += result.bytesWritten;
            offset += result.bytesWritten;
          }
          progress(offset);
        }
        if (offset !== artifact.size) throw new Error('Truncated update response');
        await handle.sync();
        return;
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally { reader.releaseLock(); }
    }
  } finally { await handle.close(); }
}
