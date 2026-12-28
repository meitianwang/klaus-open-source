// Non-React WebGL2 audio-reactive watercolor orb controller for the Screen Companion
// floating island. Reuses the shared VoiceSurfaceRenderer shader & texture, with a
// luminous 2D Canvas fallback so the orb is never blank even when WebGL2 is unavailable.

import watercolorUrl from './chat/voice-chat/watercolor.webp';
import { VoiceSurfaceRenderer } from './chat/voice-chat/surface-renderer';

export interface CompanionOrbState {
  microphone: number;
  output: number;
  outputBands?: number[];
  activity: string;
  status: 'idle' | 'controlling' | 'guiding' | 'paused';
  muted: boolean;
  reducedMotion?: boolean;
}

const clamp = (value: number): number => Math.max(0, Math.min(1, value));
const smooth = (value: number, target: number, delta: number, attack: number, release: number): number =>
  value + (target - value) * (1 - Math.exp(-delta / (target > value ? attack : release)));

function accentForState(state: CompanionOrbState): [number, number, number, number] {
  if (state.status === 'controlling') return [16 / 255, 185 / 255, 129 / 255, 1];
  if (state.status === 'paused') return [245 / 255, 158 / 255, 11 / 255, 1];
  if (state.activity === 'listening' && !state.muted && state.microphone > 0.25) {
    return [225 / 255, 45 / 255, 92 / 255, 1];
  }
  return [53 / 255, 102 / 255, 240 / 255, 1];
}

export class CompanionOrbController {
  private renderer: VoiceSurfaceRenderer | undefined;
  private fallbackCanvas: HTMLCanvasElement | undefined;
  private initStarted = false;
  private webglFailed = false;
  private running = false;
  private disposed = false;
  private frameId = 0;

  private microphone = 0;
  private output = 0;
  private previousTime = 0;
  private elapsed = 0;
  private waveFrame = 350;
  private textureFrame = 350;
  private speakingDrive = 0;
  private speakingVelocity = 0;
  private speakingBoost = 0;
  private edgeWarp = 0;
  private edgeVelocity = 0;
  private amplitude = 1;
  private flowBoost = 0;
  private scaleLevel = 0;
  private listen = 0;
  private speak = 0;
  private think = 0;
  private readonly cumulative = [0, 0, 0, 0];
  private readonly watercolor = [0, 0, 0];
  private readonly phases = [0, 2.1, 4.2];
  private readonly onContextLost: (event: Event) => void;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly readState: () => CompanionOrbState,
  ) {
    this.onContextLost = (event: Event) => {
      event.preventDefault();
      this.failTo2d();
    };
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
  }

  start(): void {
    if (this.disposed) return;
    if (!this.initStarted) {
      this.initStarted = true;
      void this.initWebgl();
    }
    if (this.running) return;
    this.running = true;
    this.previousTime = performance.now();
    // Draw a fallback frame synchronously if WebGL has not finished texture decode yet,
    // so first paint and automated captures never observe an empty canvas.
    if (!this.renderer) {
      this.draw2dFrame(0);
    }
    const reduced = this.readState().reducedMotion === true;
    if (!reduced) {
      this.frameId = requestAnimationFrame(now => this.tick(now));
    }
  }

  stop(): void {
    this.running = false;
    if (this.frameId) {
      cancelAnimationFrame(this.frameId);
      this.frameId = 0;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.renderer?.dispose();
    this.renderer = undefined;
    this.fallbackCanvas?.remove();
    this.fallbackCanvas = undefined;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
  }

  private async initWebgl(): Promise<void> {
    try {
      const gl = this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true });
      if (!gl) {
        this.failTo2d();
        return;
      }
      const image = new Image();
      image.src = watercolorUrl;
      await image.decode();
      if (this.disposed) return;
      this.renderer = new VoiceSurfaceRenderer(gl, image);
      if (this.fallbackCanvas) {
        this.fallbackCanvas.hidden = true;
        this.canvas.hidden = false;
      }
      this.canvas.dataset.renderer = 'webgl';
      this.drawWebglFrame(performance.now());
    } catch {
      if (!this.disposed) this.failTo2d();
    }
  }

  private failTo2d(): void {
    this.webglFailed = true;
    this.renderer?.dispose();
    this.renderer = undefined;
    this.canvas.dataset.renderer = '2d-fallback';
    this.draw2dFrame(this.elapsed);
  }

  private tick(now: number): void {
    if (this.disposed || !this.running) return;
    if (this.renderer) {
      this.drawWebglFrame(now);
    } else {
      const delta = Math.min(0.05, Math.max(0, (now - this.previousTime) / 1000));
      this.previousTime = now;
      if (!this.readState().reducedMotion) this.elapsed += delta;
      this.draw2dFrame(this.elapsed);
    }
    if (!this.readState().reducedMotion) {
      this.frameId = requestAnimationFrame(ts => this.tick(ts));
    }
  }

  private drawWebglFrame(now: number): void {
    if (!this.renderer || this.disposed) return;
    const delta = Math.min(0.05, Math.max(0, (now - this.previousTime) / 1000));
    this.previousTime = now;
    const current = this.readState();
    if (!current.reducedMotion) this.elapsed += delta;
    this.microphone = smooth(this.microphone, current.muted ? 0 : clamp(current.microphone * 1.85), delta, 0.08, 0.28);
    this.output = smooth(this.output, clamp(current.output), delta, 0.045, 0.14);
    const speaking = current.activity === 'speaking';
    const thinking = current.activity === 'thinking' || current.status === 'controlling';
    this.listen = smooth(this.listen, speaking || thinking ? 0 : 1, delta, 0.28, 0.28);
    this.speak = smooth(this.speak, speaking ? 1 : 0, delta, 0.28, 0.28);
    this.think = smooth(this.think, thinking ? 1 : 0, delta, 0.28, 0.28);
    const bands = current.outputBands ?? [this.output, this.output, this.output, this.output];
    for (let i = 0; i < 4; i++) {
      this.cumulative[i] = (this.cumulative[i] ?? 0) + (bands[i] ?? 0) * delta * 60 * 40 * (1 - Math.exp(-delta / 2));
    }
    const energy = this.output >= 0.024 ? clamp(Math.max(...this.cumulative) / 12) : 0;
    const waveform = Math.pow(1 - Math.exp(-this.output * 4), 1.15);
    this.speakingDrive = smooth(this.speakingDrive, waveform, delta, 0.045, 0.14);
    const targetBoost = this.speakingDrive * 0.56 * (1.8 + Math.max(this.output, energy) * 4.6);
    const steps = Math.max(1, Math.ceil(delta * 120));
    const step = delta / steps;
    for (let i = 0; i < steps; i++) {
      this.speakingVelocity += ((targetBoost - this.speakingBoost) * Math.pow(Math.PI * 12, 2) - this.speakingVelocity * 0.76 * Math.PI * 24) * step;
      this.speakingBoost += this.speakingVelocity * step;
      this.edgeVelocity += ((this.microphone * 0.11 - this.edgeWarp) * Math.pow(Math.PI * 14, 2) - this.edgeVelocity * 0.36 * Math.PI * 28) * step;
      this.edgeWarp += this.edgeVelocity * step;
    }
    this.amplitude = smooth(this.amplitude, 1 + waveform * 0.5, delta, 0.1, 0.28);
    this.flowBoost = smooth(this.flowBoost, Math.max(this.output, energy) * 0.96, delta, 0.055, 0.16);
    const offsets = this.watercolor.map((value, index) => {
      const next = smooth(value, this.output >= 0.024 ? clamp((this.cumulative[index] ?? 0) / 12) : 0, delta, 0.07, 0.22);
      this.watercolor[index] = next;
      const mult = [0.72, 1, 1.28][index] ?? 1;
      this.phases[index] = (this.phases[index] ?? 0) + delta * 0.65 * mult * (1 + next * 1.5);
      return [
        Math.cos(this.phases[index]!) * next * 0.1 + Math.sin(this.elapsed * 0.65 + index * 2.1) * energy * 0.3,
        Math.sin(this.phases[index]!) * next * 0.1,
      ];
    });
    if (!current.reducedMotion) {
      this.waveFrame += delta * 24 * Math.max(0.72, 1 + this.speakingBoost);
      this.textureFrame += delta * 24 * (1 + this.flowBoost);
    }
    this.scaleLevel = smooth(this.scaleLevel, this.output, delta, 0.09, 0.3);
    const normalized = clamp((this.scaleLevel - 0.04) / 0.42);
    const scaleAudio = normalized * normalized * (3 - 2 * normalized);
    const stateMax = Math.max(this.listen, this.speak, this.think);
    const stateAmount = clamp(stateMax / 0.9);
    const stateEase = stateAmount * stateAmount * (3 - 2 * stateAmount);
    const radius = Math.min(
      0.42,
      0.40 * (0.9 + 0.06 * this.think) * (0.86 + 0.14 * stateEase) + scaleAudio * 0.40 * 0.12 +
        (1 - this.think) * (1 - scaleAudio) * (Math.sin(this.elapsed * Math.PI * 0.34) * 0.5 + 0.5) * 0.40 * 0.015,
    );
    const cssSize = Math.max(52, this.canvas.clientWidth || 52);
    const size = Math.max(52, Math.round(cssSize * Math.min(window.devicePixelRatio || 2, 2)));
    if (this.canvas.width !== size || this.canvas.height !== size) {
      this.canvas.width = size;
      this.canvas.height = size;
    }
    try {
      this.renderer.draw({
        waveFrame: this.waveFrame,
        baseShaderFrame: 350 + this.elapsed * 24,
        waveAmplitude: this.amplitude,
        textureFlowFrame: this.textureFrame,
        textureEdgeWarp: this.edgeWarp,
        listeningTextureNoiseScale: 1 + this.microphone * 1.25,
        speakingWatercolorOffset0: offsets[0]!,
        speakingWatercolorOffset1: offsets[1]!,
        speakingWatercolorOffset2: offsets[2]!,
        accentColor: accentForState(current),
        micLevel: this.microphone,
        surfaceScale: radius * 2,
        userSpeakingScale: this.microphone > 0.42 ? 1 : 0,
        connectionRevealAmount: 1,
        preConnectionDotVisibility: 0,
        preConnectionDotColor: [0, 0, 0, 1],
      });
      this.canvas.dataset.renderer = 'webgl';
    } catch {
      this.failTo2d();
    }
  }

  private draw2dFrame(t: number): void {
    // Use a sibling 2D canvas if WebGL context already owns the primary canvas.
    let target: HTMLCanvasElement = this.canvas;
    if (this.webglFailed || this.initStarted) {
      if (!this.fallbackCanvas) {
        this.fallbackCanvas = this.canvas.ownerDocument.createElement('canvas');
        this.fallbackCanvas.className = this.canvas.className;
        this.fallbackCanvas.width = 104;
        this.fallbackCanvas.height = 104;
        this.canvas.after(this.fallbackCanvas);
      }
      if (!this.renderer) {
        this.fallbackCanvas.hidden = false;
        this.canvas.hidden = true;
        target = this.fallbackCanvas;
      }
    }
    const ctx = target.getContext('2d');
    if (!ctx) return;
    const current = this.readState();
    const w = target.width || 104;
    const h = target.height || 104;
    const cx = w / 2;
    const cy = h / 2;
    const radius = Math.min(w, h) / 2;
    ctx.clearRect(0, 0, w, h);
    const voiceActive = current.activity === 'listening' || current.activity === 'speaking';
    const amp = Math.min(1, Math.max(current.microphone, current.output) * 2.2 + (voiceActive ? 0.34 : 0.14));
    const baseGrad = ctx.createRadialGradient(cx * 0.72, cy * 0.66, radius * 0.08, cx, cy, radius);
    if (current.status === 'controlling') {
      baseGrad.addColorStop(0, '#6ee7b7'); baseGrad.addColorStop(0.45, '#059669'); baseGrad.addColorStop(1, '#064e3b');
    } else if (current.status === 'paused') {
      baseGrad.addColorStop(0, '#fde68a'); baseGrad.addColorStop(0.45, '#d97706'); baseGrad.addColorStop(1, '#78350f');
    } else if (voiceActive && !current.muted && current.microphone > 0.25) {
      baseGrad.addColorStop(0, '#fda4af'); baseGrad.addColorStop(0.45, '#e11d48'); baseGrad.addColorStop(1, '#7f1d1d');
    } else {
      baseGrad.addColorStop(0, '#7dd3fc'); baseGrad.addColorStop(0.45, '#2563eb'); baseGrad.addColorStop(1, '#1e1b4b');
    }
    ctx.fillStyle = baseGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    const blobs = current.status === 'controlling'
      ? ['rgba(167,243,208,0.72)', 'rgba(56,189,248,0.58)', 'rgba(16,185,129,0.52)']
      : current.status === 'paused'
        ? ['rgba(254,243,199,0.72)', 'rgba(251,191,36,0.58)', 'rgba(249,115,22,0.48)']
        : ['rgba(186,230,253,0.72)', 'rgba(129,140,248,0.62)', 'rgba(192,132,252,0.52)'];
    for (let i = 0; i < 3; i++) {
      const angle = t * (1.15 + i * 0.5) + i * 2.09;
      const ox = cx + Math.cos(angle) * (radius * (0.22 + amp * 0.16));
      const oy = cy + Math.sin(angle * 1.12) * (radius * (0.22 + amp * 0.16));
      const r = radius * (0.56 + amp * 0.18 + i * 0.06);
      const grad = ctx.createRadialGradient(ox, oy, 2, ox, oy, r);
      grad.addColorStop(0, blobs[i]!);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(ox, oy, r, 0, Math.PI * 2);
      ctx.fill();
    }
    const spec = ctx.createRadialGradient(cx * 0.68, cy * 0.56, 1, cx * 0.68, cy * 0.56, radius * 0.52);
    spec.addColorStop(0, 'rgba(255,255,255,0.75)');
    spec.addColorStop(0.55, 'rgba(255,255,255,0.18)');
    spec.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = spec;
    ctx.beginPath();
    ctx.arc(cx * 0.68, cy * 0.56, radius * 0.52, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    target.dataset.renderer = '2d-fallback';
  }
}
