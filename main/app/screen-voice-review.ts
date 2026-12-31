import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { SpeechHelper } from '../services/voice/helper';

// Only locally captured speech can resolve a displayed prompt. Never consume
// a model caption, partial transcript, or audio buffered before the prompt.
export class VoiceReview {
  private generation = 0;
  private utterance?: { id: string; packets: Buffer[]; quiet: number };
  private recognition?: SpeechHelper;
  available = false;

  constructor(private readonly executable: string, private readonly locale: string,
    readonly pending: () => boolean, private readonly begin: (id: string) => void,
    private readonly finish: (id: string, text: string) => void) {}

  async probe(): Promise<void> {
    const generation = ++this.generation;
    try {
      const { stdout } = await promisify(execFile)(this.executable, ['--locale', this.locale, '--probe'], { timeout: 2000 });
      const state = JSON.parse(stdout);
      this.available = generation === this.generation && state.authorization === 3 && state.available && state.onDevice;
    } catch { this.available = false; }
  }

  audio(pcm: Buffer): void {
    if (!this.available || this.recognition || pcm.length !== 4800) return;
    if (!this.pending()) { this.reset(); return; }
    const samples = Buffer.alloc(1600);
    let power = 0;
    for (let i = 0; i < pcm.length; i += 6) {
      const sample = (pcm.readInt16LE(i) + pcm.readInt16LE(i + 2) + pcm.readInt16LE(i + 4)) / 3;
      samples.writeInt16LE(sample, i / 3);
      power += sample * sample;
    }
    const active = power > 800 * 140 ** 2;
    if (!this.utterance) {
      if (!active) return;
      this.utterance = { id: randomUUID(), packets: [], quiet: 0 };
      this.begin(this.utterance.id);
    }
    const part = this.utterance;
    part.packets.push(samples);
    part.quiet = active ? 0 : part.quiet + 1;
    if (part.packets.length > 80) this.reset();
    else if (part.quiet >= 10) void this.recognize(part.id, part.packets);
  }

  private async recognize(id: string, packets: Buffer[]): Promise<void> {
    let final = '';
    const helper = this.recognition = new SpeechHelper({
      command: { executable: this.executable }, locale: this.locale, hotwords: [],
      onEvent: async event => { if (event.type === 'final') final = String(event.text ?? ''); },
      onFailure: async () => { final = ''; },
    });
    try {
      await helper.ready;
      for (const packet of packets) await helper.audio(packet);
      await helper.stop();
      await helper.done;
      if (this.recognition === helper && this.pending()) this.finish(id, final);
    } catch { /* Recognition failure leaves the visible prompt in charge. */ }
    finally { if (this.recognition === helper) this.reset(); }
  }

  private reset(): void {
    this.recognition?.close();
    this.recognition = undefined;
    if (this.utterance) this.finish(this.utterance.id, '');
    this.utterance = undefined;
  }

  close(): void {
    this.available = false;
    ++this.generation;
    this.reset();
  }
}
