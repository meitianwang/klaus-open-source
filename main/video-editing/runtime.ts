import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { message, record, type Data } from '../visuals/data';

interface Pending { resolve(value: Data): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

/** The desktop owns the complete media runtime's lifetime; it is not a second agent. */
export class VideoEditingRuntime {
  private process: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private stopped = false;
  constructor(private readonly pluginRoot: string, readonly data: string) {}
  private start(): void {
    if (this.process) {
      const existing = this.process;
      if (
        existing.exitCode === null &&
        existing.signalCode === null &&
        !existing.stdin.destroyed &&
        !existing.stdin.writableEnded &&
        existing.stdin.writable
      ) {
        return;
      }
      this.process = undefined;
    }
    if (this.stopped) throw new Error('The video runtime has closed.');
    mkdirSync(this.data, { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, [join(this.pluginRoot, 'runtime', 'host', 'worker.mjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VIDEO_EDITING_DATA: this.data },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.process = child;
    child.stderr.on('error', () => {});
    child.stderr.on('data', bytes => {
      try { appendFileSync(join(this.data, 'runtime.log'), bytes); } catch { /* Best-effort diagnostic log. */ }
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', () => {});
    lines.on('line', line => {
      let packet: Data;
      try { packet = record(JSON.parse(line)); } catch { return; }
      const id = Number(packet.id), request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id); clearTimeout(request.timer);
      if (packet.error) request.reject(new Error(typeof packet.error === 'string' ? packet.error : String(record(packet.error).message ?? 'Video runtime request failed.')));
      else request.resolve(Array.isArray(packet.result) ? { jobs: packet.result } : record(packet.result));
    });
    let settled = false;
    const ended = (error: Error) => {
      if (settled) return;
      settled = true;
      lines.close();
      if (this.process === child) this.process = undefined;
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
      this.pending.clear();
    };
    child.stdin.on('error', error => {
      if (!this.stopped) ended(new Error(`The video runtime stopped (${message(error)}). Its project files were preserved.`));
    });
    child.stdout.on('error', error => {
      if (!this.stopped) ended(new Error(`The video runtime stopped (${message(error)}). Its project files were preserved.`));
    });
    child.once('error', error => ended(error));
    child.once('exit', (code, signal) => ended(new Error(`The video runtime stopped (${code ?? signal}). Its project files were preserved.`)));
  }
  isRunning(): boolean {
    return Boolean(
      this.process &&
      !this.stopped &&
      this.process.exitCode === null &&
      this.process.signalCode === null &&
      !this.process.stdin.destroyed &&
      !this.process.stdin.writableEnded &&
      this.process.stdin.writable,
    );
  }
  request(method: string, params: Data = {}, timeoutMs = 120_000): Promise<Data> {
    this.start();
    const child = this.process!, id = ++this.nextId;
    if (child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
      if (this.process === child) this.process = undefined;
      return Promise.reject(new Error('The video runtime stopped (EPIPE). Its project files were preserved.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`The video runtime did not finish ${method}. Inspect its job state before retrying a write.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
        if (!error) return;
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(new Error(message(error)));
        }
        if (this.process === child) this.process = undefined;
      });
    });
  }
  async close(): Promise<void> {
    if (this.stopped) return;
    const child = this.process;
    if (!child || child.exitCode !== null) { this.stopped = true; this.process = undefined; return; }
    try { await this.request('close', {}, 10_000); } catch { /* process exited or stopped responding */ }
    this.stopped = true;
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      try { child.stdin.end(); } catch { /* stdin closed */ }
    }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) { resolve(); return; }
      const timer = setTimeout(() => { try { child.kill(); } catch { /* exited */ } resolve(); }, 5_000);
      timer.unref?.();
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}
