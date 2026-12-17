// Audio in for voiced: 16 kHz s16le mono in 40 ms chunks (1280 bytes), from the
// mic through ffmpeg avfoundation, or from a WAV file (the test seam: the same
// chunks, pulled on demand, so a fixture plays only while voiced is reading).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { CHUNK_MS } from "./endpointer";

export const RATE = 16000;
export const CHUNK_SAMPLES = (RATE * CHUNK_MS) / 1000; // 640
export const CHUNK_BYTES = CHUNK_SAMPLES * 2; // 1280
/** The built-in mic by name: AirPods also list as an input, and taking their
 * mic drops them into the low-quality call profile. */
export const DEFAULT_DEVICE = "MacBook Pro Microphone";
/** All-exact-zero frames this long after open read as a TCC denial, not a quiet room. */
export const MIC_SILENT_MS = 2000;

/** The C device's pcm_rms over one chunk, truncated as `(uint32_t)rms`. */
export function rms(chunk: Uint8Array): number {
  const v = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const n = chunk.byteLength >> 1;
  if (!n) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(i * 2, true);
    acc += s * s;
  }
  return Math.trunc(Math.sqrt(acc / n));
}

export function isAllZero(chunk: Uint8Array): boolean {
  for (const b of chunk) if (b !== 0) return false;
  return true;
}

/** The PCM of a 16 kHz / 16-bit / mono WAV with any chunk layout. */
export function wavPcm(buf: Uint8Array, name = "wav"): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) =>
    String.fromCharCode(buf[o] ?? 0, buf[o + 1] ?? 0, buf[o + 2] ?? 0, buf[o + 3] ?? 0);
  if (buf.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE")
    throw new Error(`${name}: not RIFF/WAVE`);
  let fmtOk = false;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt ") {
      const format = v.getUint16(o + 8, true);
      const ch = v.getUint16(o + 10, true);
      const rate = v.getUint32(o + 12, true);
      const bits = v.getUint16(o + 22, true);
      if (format !== 1 || ch !== 1 || rate !== RATE || bits !== 16) {
        throw new Error(
          `${name}: want 16 kHz mono s16 PCM, got format ${format} ${ch} ch ${rate} Hz ${bits} bit`,
        );
      }
      fmtOk = true;
    } else if (id === "data") {
      if (!fmtOk) throw new Error(`${name}: data before fmt`);
      const end = size === 0xffffffff ? buf.length : Math.min(buf.length, o + 8 + size);
      return buf.subarray(o + 8, end);
    }
    o += 8 + size + (size & 1);
  }
  throw new Error(`${name}: no data chunk`);
}

/** 44-byte RIFF header for 16 kHz / 16-bit / mono PCM. */
export function wavHeader(pcmBytes: number): Uint8Array {
  const h = new Uint8Array(44);
  const v = new DataView(h.buffer);
  const put = (o: number, s: string) => [...s].forEach((c, i) => (h[o + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + pcmBytes, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, pcmBytes, true);
  return h;
}

export interface Capture {
  /** What was opened, e.g. "mic:MacBook Pro Microphone" or the file path. */
  readonly source: string;
  /** The next 40 ms chunk, or null at the end of a file / when the mic closed. */
  next(): Promise<Uint8Array | null>;
  /** Drops the chunks that queued up unread (the mic kept running); returns how many. */
  flush(): number;
  close(): void;
}

export type Clock = "real" | "fast";

/** `mic`, `mic:<device name>` or a WAV path. With the real clock a file is paced
 * at 40 ms per chunk (as the mic would be); with the fast clock it is not. */
export function openCapture(input: string, clock: Clock = "real"): Capture {
  if (input === "mic" || input.startsWith("mic:")) {
    return openMic(input === "mic" ? DEFAULT_DEVICE : input.slice(4) || DEFAULT_DEVICE);
  }
  return openFile(input, clock);
}

export function ffmpegArgv(device: string): string[] {
  return [
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "avfoundation",
    "-i",
    `:${device}`,
    "-ac",
    "1",
    "-ar",
    String(RATE),
    "-f",
    "s16le",
    "-",
  ];
}

function openMic(device: string): Capture {
  const [cmd, ...args] = ffmpegArgv(device);
  const child: ChildProcessWithoutNullStreams = spawn(cmd ?? "ffmpeg", args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  return chunker(`mic:${device}`, child);
}

/** Re-cuts a child's stdout into 1280-byte chunks with a pull queue. */
export function chunker(source: string, child: ChildProcessWithoutNullStreams): Capture {
  let pending = new Uint8Array(0);
  const ready: Uint8Array[] = [];
  const waiters: ((c: Uint8Array | null) => void)[] = [];
  let ended = false;
  let errText = "";
  const push = (c: Uint8Array | null) => {
    const w = waiters.shift();
    if (w) w(c);
    else if (c) ready.push(c);
  };
  child.stdout.on("data", (d: Buffer) => {
    const merged = new Uint8Array(pending.length + d.length);
    merged.set(pending);
    merged.set(d, pending.length);
    let o = 0;
    for (; o + CHUNK_BYTES <= merged.length; o += CHUNK_BYTES)
      push(merged.slice(o, o + CHUNK_BYTES));
    pending = merged.slice(o);
  });
  child.stderr.on("data", (d: Buffer) => {
    errText = (errText + d.toString()).slice(-2000);
  });
  const finish = () => {
    ended = true;
    while (waiters.length) waiters.shift()?.(null);
  };
  child.on("close", finish);
  child.on("error", (e) => {
    errText += String(e);
    finish();
  });
  return {
    source,
    next() {
      const c = ready.shift();
      if (c) return Promise.resolve(c);
      if (ended) return Promise.resolve(null);
      return new Promise((res) => waiters.push(res));
    },
    flush() {
      return ready.splice(0).length;
    },
    close() {
      if (!child.killed) child.kill("SIGTERM");
    },
    get stderr() {
      return errText;
    },
  } as Capture & { stderr: string };
}

function openFile(path: string, clock: Clock): Capture {
  const pcm = wavPcm(new Uint8Array(readFileSync(path)), path);
  let o = 0;
  let due = 0;
  return {
    source: path,
    async next() {
      if (o + CHUNK_BYTES > pcm.length) return null;
      const c = pcm.slice(o, o + CHUNK_BYTES);
      o += CHUNK_BYTES;
      if (clock === "real") {
        const now = performance.now();
        // Paced from the first read, or again after a pause (voiced held): a file is
        // the room while listening, so the time it was not read never happened.
        if (!due || now - due > 4 * CHUNK_MS) due = now;
        due += CHUNK_MS;
        if (due > now) await Bun.sleep(due - now);
      }
      return c;
    },
    flush() {
      return 0;
    },
    close() {
      o = pcm.length;
    },
  };
}

/** Watches the first MIC_SILENT_MS: true once that span was all exact zeros. */
export class SilenceProbe {
  private ms = 0;
  private sawSignal = false;
  decided: boolean | null = null;
  feed(chunk: Uint8Array): boolean | null {
    if (this.decided !== null) return this.decided;
    if (!isAllZero(chunk)) this.sawSignal = true;
    this.ms += CHUNK_MS;
    if (this.sawSignal) this.decided = false;
    else if (this.ms >= MIC_SILENT_MS) this.decided = true;
    return this.decided;
  }
}
