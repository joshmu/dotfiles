// Synthetic 16 kHz s16 PCM for tests: seeded noise, tones and clicks, and
// splicing real fixture WAVs. Never microphone audio.
import { readFileSync } from "node:fs";
import { RATE, wavHeader, wavPcm } from "../capture";

export class Pcm {
  private parts: Int16Array[] = [];
  private seed: number;
  constructor(seed = 7) {
    this.seed = seed;
  }
  private rand() {
    this.seed = (Math.imul(this.seed, 1103515245) + 12345) >>> 0;
    return (this.seed >>> 8) / 0x1000000;
  }
  /** Uniform noise with the given RMS. */
  noise(ms: number, level: number): this {
    const n = Math.round((RATE * ms) / 1000);
    const a = new Int16Array(n);
    const amp = level * Math.sqrt(3);
    for (let i = 0; i < n; i++) a[i] = Math.round((this.rand() * 2 - 1) * amp);
    this.parts.push(a);
    return this;
  }
  zeros(ms: number): this {
    this.parts.push(new Int16Array(Math.round((RATE * ms) / 1000)));
    return this;
  }
  /** A sine at `level` RMS (a stand-in for a voice). */
  tone(ms: number, level: number, hz = 220): this {
    const n = Math.round((RATE * ms) / 1000);
    const a = new Int16Array(n);
    for (let i = 0; i < n; i++)
      a[i] = Math.round(level * Math.SQRT2 * Math.sin((2 * Math.PI * hz * i) / RATE));
    this.parts.push(a);
    return this;
  }
  /** Short keyboard-like clicks over noise: `perSec` 10 ms bursts at `level`. */
  clicks(ms: number, floor: number, level: number, perSec = 6): this {
    const every = Math.round(1000 / perSec);
    for (let t = 0; t < ms; t += every) this.noise(10, level).noise(every - 10, floor);
    return this;
  }
  wav(path: string, gain = 1): this {
    const pcm = wavPcm(new Uint8Array(readFileSync(path)), path);
    const src = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
    this.parts.push(
      gain === 1 ? src : src.map((v) => Math.max(-32768, Math.min(32767, Math.round(v * gain)))),
    );
    return this;
  }
  get ms(): number {
    return (this.parts.reduce((n, p) => n + p.length, 0) * 1000) / RATE;
  }
  bytes(): Uint8Array {
    const n = this.parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(44 + n * 2);
    out.set(wavHeader(n * 2));
    const v = new DataView(out.buffer);
    let o = 44;
    for (const p of this.parts)
      for (const s of p) {
        v.setInt16(o, s, true);
        o += 2;
      }
    return out;
  }
}
