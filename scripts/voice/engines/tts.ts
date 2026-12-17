// Local text-to-speech for voiced's replies, as 16 kHz / 16-bit / mono PCM.
//
// VOICED_TTS picks the engine (default phonon; index.ts refuses anything else, macOS say included).
// There is no automatic fallback between engines: a failure is an error.
//   phonon    the warm worker (tts_worker.py, one long-lived process): Phonon 31m, voice Harper,
//             streamed chunk by chunk as it renders. Spawned on the first reply, never at voiced
//             start; gone after 10 idle minutes.
//   kokoro    the same worker with Kokoro-82M af_bella, one chunk per sentence (the alternative).
//             VOICED_TTS_VOICE overrides the voice; VOICED_TTS_WORKER replaces the worker command.
//   fixture   VOICED_TTS_FIXTURE (default ../test/fixtures/q1.wav, rendered by Phonon)
//   silence   zeros, chars x 65 ms clamped to 1-40 s, one chunk per sentence
// VOICED_TTS_FAKE=slow:<ms>|sentence:<ms>|fail|failmid|hang wraps any engine (tests):
// slow delays the first chunk, sentence delays every chunk, failmid fails after the first chunk.
// pcmStream() yields PCM as the engine produces it; synthesize() collects it into one WAV file.
import type { Subprocess } from "bun";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RATE = 16000;
export const HEADER = 44;
const TIMEOUT_MS = Number(process.env.VOICED_TTS_TIMEOUT_MS ?? 30_000); // per chunk, first one included
const WORKER_CMD = process.env.VOICED_TTS_WORKER
  ? process.env.VOICED_TTS_WORKER.split(" ").filter(Boolean)
  : [join(import.meta.dir, "tts_worker.py")];
const CHUNK_MIN = 80; // characters: a chunk may always be this long
const CHUNK_GROWTH = 3; // ... or up to this many times the previous chunk
const FIXTURE = process.env.VOICED_TTS_FIXTURE ?? join(import.meta.dir, "../test/fixtures/q1.wav");

export type Engine = "phonon" | "kokoro" | "fixture" | "silence";
const WORKER_ENGINES: Engine[] = ["phonon", "kokoro"];
export interface TtsResult {
  path: string;
  engine: string;
  ms: number;
  bytes: number; // PCM bytes after the header
}

export function engineName(): Engine {
  const e = process.env.VOICED_TTS || "phonon";
  if (["phonon", "kokoro", "fixture", "silence"].includes(e)) return e as Engine;
  throw new Error(`unknown VOICED_TTS engine ${e}`);
}

/** 44-byte RIFF header for 16 kHz / 16-bit / mono PCM; `pcmBytes` 0xFFFFFFFF marks a stream. */
export function wavHeader(pcmBytes: number): Uint8Array {
  const h = new Uint8Array(HEADER);
  const v = new DataView(h.buffer);
  const tag = (o: number, s: string) => [...s].forEach((c, i) => (h[o + i] = c.charCodeAt(0)));
  const stream = pcmBytes === 0xffffffff;
  tag(0, "RIFF");
  v.setUint32(4, stream ? 0xffffffff : 36 + pcmBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, pcmBytes, true);
  return h;
}

/** The PCM of a 16000/16/1 WAV with any chunk layout (some writers add FLLR and others). */
export function pcmOf(buf: Uint8Array): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (buf.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE")
    throw new Error("engine output is not RIFF/WAVE");
  let fmt = false;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt ") {
      const format = v.getUint16(o + 8, true),
        ch = v.getUint16(o + 10, true);
      const rate = v.getUint32(o + 12, true),
        bits = v.getUint16(o + 22, true);
      if (format !== 1 || ch !== 1 || rate !== RATE || bits !== 16)
        throw new Error(
          `engine output is format=${format} rate=${rate} bits=${bits} channels=${ch}`,
        );
      fmt = true;
    } else if (id === "data") {
      if (!fmt) throw new Error("engine output has data before fmt");
      const end = Math.min(buf.length, o + 8 + size);
      return buf.slice(o + 8, end - ((end - o - 8) & 1));
    }
    o += 8 + size + (size & 1);
  }
  throw new Error("engine output has no data chunk");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), {
      once: true,
    });
  });
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

let log = (msg: string) => console.error(msg);
export function setLogger(fn: (msg: string) => void) {
  log = fn;
}

/** Speech chunks in order, each synthesized and streamed on its own. Sentences
 * (split after . ? ! and a space), with each chunk at most max(CHUNK_MIN,
 * CHUNK_GROWTH x the previous chunk) characters, cut at the last comma inside
 * that cap, else the last space. Kokoro renders ~4.5x faster than real time,
 * so a chunk up to ~3x the length of the one playing is ready before that one
 * ends: no gap after a short opening sentence, and the first audio still comes
 * from the first sentence alone. */
export function sentences(text: string): string[] {
  const out: string[] = [];
  for (const sentence of text.split(/(?<=[.?!])\s+/)) {
    let rest = sentence.trim();
    while (rest) {
      const prev = out.length ? out[out.length - 1].length : CHUNK_MIN;
      const cap = Math.max(CHUNK_MIN, CHUNK_GROWTH * prev);
      if (rest.length <= cap) {
        out.push(rest);
        break;
      }
      const head = rest.slice(0, cap + 1);
      let cut = head.lastIndexOf(", ") + 1;
      if (cut <= 0) cut = head.lastIndexOf(" ");
      if (cut <= 0) cut = cap;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
  }
  return out;
}

// ---- the warm worker -------------------------------------------------------------------------
interface WorkerJob {
  chunks: Uint8Array[];
  done: boolean;
  error?: string;
  wake?: () => void;
}

class TtsWorker {
  proc: Subprocess<"pipe", "pipe", "ignore">;
  jobs = new Map<number, WorkerJob>();
  alive = true;
  ready: Promise<void>;
  private readyOk!: () => void;
  private readyFail!: (e: Error) => void;
  private t0 = performance.now();

  constructor() {
    this.ready = new Promise((ok, fail) => ((this.readyOk = ok), (this.readyFail = fail)));
    this.ready.catch(() => {});
    const model = engineName();
    this.proc = Bun.spawn(WORKER_CMD, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, VOICED_TTS_MODEL: model },
    });
    log(`tts worker started pid=${this.proc.pid} model=${model}`);
    void this.read();
    void this.proc.exited.then((code) => {
      this.alive = false;
      log(`tts worker exited code=${code}`);
      this.readyFail(new Error("worker exited"));
      for (const j of this.jobs.values()) {
        j.error ??= "worker exited";
        j.wake?.();
      }
    });
  }

  private async read() {
    let buf: Uint8Array = new Uint8Array(0);
    try {
      for await (const c of this.proc.stdout as any as AsyncIterable<Uint8Array>) {
        buf = buf.length ? concat([buf, c]) : c;
        while (buf.length >= 9) {
          const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          const len = v.getUint32(5, true);
          if (buf.length < 9 + len) break;
          this.frame(String.fromCharCode(buf[0]), v.getUint32(1, true), buf.slice(9, 9 + len));
          buf = buf.slice(9 + len);
        }
      }
    } catch {}
  }

  private frame(kind: string, id: number, payload: Uint8Array) {
    if (kind === "R") {
      log(`tts worker ready ms=${Math.round(performance.now() - this.t0)}`);
      return this.readyOk();
    }
    const j = this.jobs.get(id);
    if (!j) return; // a cancelled job's late frames
    if (kind === "A") j.chunks.push(payload);
    else if (kind === "E") j.done = true;
    else if (kind === "X") j.error = new TextDecoder().decode(payload) || "worker failed";
    j.wake?.();
  }

  send(msg: object) {
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
    this.proc.stdin.flush();
  }
}

let worker: TtsWorker | null = null;
let nextJob = 1;

/** The live worker, spawned on first use (lazily: speech off never starts one). */
function warmWorker(): TtsWorker {
  if (!worker || !worker.alive) worker = new TtsWorker();
  return worker;
}

export function workerPid(): number | null {
  return worker?.alive ? worker.proc.pid : null;
}

async function* workerStream(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const w = warmWorker();
  await Promise.race([
    w.ready,
    new Promise<void>((_, fail) =>
      signal.addEventListener("abort", () => fail(new Error("aborted")), { once: true }),
    ),
  ]);
  const id = nextJob++;
  const job: WorkerJob = { chunks: [], done: false };
  w.jobs.set(id, job);
  w.send({ id, text, sentences: sentences(text) });
  const cancel = () => {
    if (w.alive && !job.done) w.send({ cancel: id });
    job.wake?.();
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (job.chunks.length) {
        yield job.chunks.shift()!;
        continue;
      }
      if (signal.aborted) throw new Error("aborted");
      if (job.error) throw new Error(`worker: ${job.error}`);
      if (job.done) return;
      await new Promise<void>((wake) => (job.wake = wake));
      job.wake = undefined;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!job.done && !signal.aborted && w.alive) w.send({ cancel: id }); // consumer stopped early
    w.jobs.delete(id);
  }
}

/** Raw PCM chunks from the engine (no fakes). */
async function* engineStream(
  engine: Engine,
  text: string,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (WORKER_ENGINES.includes(engine)) return yield* workerStream(text, signal);
  if (engine === "silence") {
    const total =
      Math.round((Math.min(40_000, Math.max(1_000, text.length * 65)) / 1000) * RATE) * 2;
    const parts = sentences(text);
    const chars = parts.reduce((n, p) => n + p.length, 0) || 1;
    let left = total;
    for (const [i, p] of parts.entries()) {
      const n = i === parts.length - 1 ? left : Math.floor((total * p.length) / chars / 2) * 2;
      left -= n;
      yield new Uint8Array(n);
    }
    return;
  }
  yield pcmOf(new Uint8Array(readFileSync(FIXTURE))); // fixture
}

/** PCM as the engine produces it, with VOICED_TTS_FAKE applied. Throws on failure, on abort,
 * and when no chunk arrives within the timeout (30 s). */
export async function* pcmStream(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const fake = process.env.VOICED_TTS_FAKE ?? "";
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal.addEventListener("abort", stop, { once: true });
  let timedOut = false;
  let timer = setTimeout(() => ((timedOut = true), ctl.abort()), TIMEOUT_MS);
  const rearm = () => (
    clearTimeout(timer),
    (timer = setTimeout(() => ((timedOut = true), ctl.abort()), TIMEOUT_MS))
  );
  try {
    if (fake === "fail") throw new Error("fake fail");
    if (fake === "hang") await sleep(24 * 3600_000, ctl.signal);
    const slow = /^slow:(\d+)$/.exec(fake);
    if (slow) await sleep(Number(slow[1]), ctl.signal);
    const each = /^sentence:(\d+)$/.exec(fake);
    for await (const chunk of engineStream(engineName(), text, ctl.signal)) {
      if (each) await sleep(Number(each[1]), ctl.signal);
      rearm();
      yield chunk;
      if (fake === "failmid") throw new Error("fake failmid");
    }
  } catch (e) {
    if (timedOut && !signal.aborted) throw new Error(`timed out after ${TIMEOUT_MS} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** Synthesizes `text` into `out` (a canonical WAV). Throws on failure, timeout (30 s) or abort. */
export async function synthesize(
  text: string,
  out: string,
  signal: AbortSignal,
): Promise<TtsResult> {
  const t0 = performance.now();
  const parts: Uint8Array[] = [];
  for await (const c of pcmStream(text, signal)) parts.push(c);
  const pcm = concat(parts);
  if (pcm.length < 2) throw new Error("engine produced no audio");
  const part = `${out}.part`;
  writeFileSync(part, concat([wavHeader(pcm.length), pcm]));
  renameSync(part, out); // a cache file exists only after a clean finish
  return {
    path: out,
    engine: engineName(),
    ms: Math.round(performance.now() - t0),
    bytes: pcm.length,
  };
}
