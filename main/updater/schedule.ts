import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ElectronRelease } from './policy';

const HOUR = 3_600_000;
const MAX_FAILURES = 3;
interface Schedule { due: number; artifact: string; failures: number; rejected?: number }

/** One deadline per installation, shared by all superseding offers until a transfer starts. */
export class DownloadSchedule {
  private readonly path: string;
  constructor(root: string, private readonly now: () => number, private readonly random: () => number) {
    this.path = join(root, 'background.json');
  }
  async clear(): Promise<void> {
    await rm(this.path, { force: true });
    await rm(this.path + '.tmp', { force: true });
  }
  private async read(): Promise<Schedule | undefined> {
    const stat = await lstat(this.path).catch(() => undefined);
    if (!stat?.isFile() || stat.size > 1024) return;
    const value = await readFile(this.path, 'utf8').then(text => JSON.parse(text) as Schedule).catch(() => undefined);
    if (value && Number.isSafeInteger(value.due) && value.due <= this.now() + 12 * HOUR &&
        Number.isInteger(value.failures) && value.failures >= 0 && typeof value.artifact === 'string') return value;
    return;
  }
  private async save(value: Schedule): Promise<void> {
    const temp = this.path + '.tmp';
    await rm(temp, { force: true });
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, this.path);
  }
  async ready(release: ElectronRelease, id: string, migration: boolean, candidate: string): Promise<boolean> {
    const previous = await this.read();
    const now = this.now();
    if (previous?.artifact === id && previous.failures) {
      return (previous.rejected ?? 0) < MAX_FAILURES && previous.due <= now;
    }
    if (migration || release.critical === true || Date.parse(release.expiresAt) <= now + 13 * HOUR) return true;
    const partial = await lstat(candidate).catch(() => undefined);
    if (partial?.isFile() && partial.size > 0) return true;
    if (previous && !previous.failures) return previous.due <= now;
    await this.save({ due: now + Math.floor((6 + 6 * this.random()) * HOUR), artifact: id, failures: 0 });
    return false;
  }
  async failed(id: string, rejected: boolean): Promise<void> {
    const previous = await this.read();
    const failures = previous?.artifact === id ? previous.failures + 1 : 1;
    // Keep recovering after outages. Bound automatic retries that repeatedly discard downloaded data.
    const priorRejections = previous?.artifact === id ? previous.rejected ?? 0 : 0;
    await this.save({ due: this.now() + Math.min(4, failures) * 15 * 60_000,
      artifact: id, failures, rejected: priorRejections + Number(rejected) });
  }
}
