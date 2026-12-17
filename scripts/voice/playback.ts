// Audio out for voiced: 16 kHz s16le mono PCM to the speakers (ffplay under the
// shared TTS lock, the one play.sh serialises hook speech on), to WAV files
// (`file:<dir>`, tests and the tracer) or to nowhere (`null`). The file and null
// sinks take the clip's own duration on the voiced clock, so half-duplex timing
// holds without sound.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RATE, wavHeader } from "./capture";

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Fast clock only: frame time passing as input is read. */
  advance(ms: number): void;
}

const aborted = () => new Error("aborted");

export function realClock(): Clock {
  return {
    now: () => performance.now(),
    advance() {},
    sleep(ms, signal) {
      return new Promise((res, rej) => {
        if (signal?.aborted) return rej(aborted());
        const t = setTimeout(res, ms);
        signal?.addEventListener("abort", () => (clearTimeout(t), rej(aborted())), {
          once: true,
        });
      });
    },
  };
}

/** Virtual time: sleeps return at once (after yielding to the event loop) and
 * move the clock; reading input moves it by the frames read. */
export function fastClock(): Clock {
  let t = 0;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
    async sleep(ms, signal) {
      if (signal?.aborted) throw aborted();
      await new Promise((r) => setImmediate(r));
      if (signal?.aborted) throw aborted();
      t += ms;
    },
  };
}

export const BYTES_PER_MS = (RATE * 2) / 1000; // 32

export interface Played {
  cut: boolean;
  /** Ms from the start of play() to the first PCM handed to the output. */
  firstSoundMs: number;
  totalMs: number;
  /** Ms of audio that had been heard when it ended (all of it unless cut). */
  heardMs: number;
}

export interface Sink {
  readonly name: string;
  play(id: string, pcm: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<Played>;
}

export function ffplayArgv(lock: string): string[] {
  return [
    "/usr/bin/lockf",
    "-k",
    lock,
    "ffplay",
    "-nodisp",
    "-autoexit",
    "-loglevel",
    "error",
    "-f",
    "s16le",
    "-ar",
    String(RATE),
    "-ch_layout",
    "mono",
    "-i",
    "-",
  ];
}

export function parseSink(spec: string, clock: Clock, env = process.env): Sink {
  if (spec === "speaker") return speakerSink(clock, env.CLAUDE_TTS_LOCK || "/tmp/claude-tts.lock");
  if (spec === "null") return clockSink("null", clock, null);
  if (spec.startsWith("file:") && spec.length > 5) return clockSink(spec, clock, spec.slice(5));
  throw new Error(`--sink must be speaker, null or file:<dir>, not ${spec}`);
}

/** Holds each chunk for its own duration on the clock; `dir` keeps <id>.wav of what was "heard". */
function clockSink(name: string, clock: Clock, dir: string | null): Sink {
  return {
    name,
    async play(id, pcm, signal) {
      const t0 = clock.now();
      let first = -1;
      let heard = 0;
      const parts: Uint8Array[] = [];
      let cut = false;
      try {
        for await (const c of pcm) {
          if (first < 0) first = clock.now() - t0;
          parts.push(c);
          await clock.sleep(c.length / BYTES_PER_MS, signal);
          heard += c.length;
        }
      } catch (e) {
        if (!signal.aborted) throw e;
        cut = true;
      }
      if (signal.aborted) cut = true;
      if (dir) {
        mkdirSync(dir, { recursive: true });
        const all = new Uint8Array(heard);
        let o = 0;
        for (const p of parts) {
          const n = Math.min(p.length, heard - o);
          if (n <= 0) break;
          all.set(p.subarray(0, n), o);
          o += n;
        }
        writeFileSync(join(dir, `${id}.wav`), Buffer.concat([wavHeader(all.length), all]));
      }
      const heardMs = Math.round(heard / BYTES_PER_MS);
      return {
        cut,
        firstSoundMs: Math.max(0, Math.round(first)),
        totalMs: Math.round(clock.now() - t0),
        heardMs,
      };
    },
  };
}

/** ffplay in its own process group (killing lockf alone would leave ffplay playing). */
function speakerSink(clock: Clock, lock: string): Sink {
  return {
    name: "speaker",
    async play(_id, pcm, signal) {
      const t0 = clock.now();
      const [cmd, ...args] = ffplayArgv(lock);
      const child = spawn(cmd ?? "/usr/bin/lockf", args, {
        stdio: ["pipe", "ignore", "pipe"],
        detached: true,
      });
      let err = "";
      child.stderr?.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-500)));
      const exited = new Promise<number | null>((res) => child.on("close", (c) => res(c)));
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGTERM");
        } catch {}
      };
      signal.addEventListener("abort", kill, { once: true });
      // Killing ffplay closes its stdin under a pending write: EPIPE arrives as an
      // 'error' event, which with no listener crashes voiced. A cut expects it.
      let pipeErr: Error | null = null;
      child.stdin?.on("error", (e) => {
        if (!signal.aborted) pipeErr = e;
      });
      let first = -1;
      let written = 0;
      try {
        for await (const c of pcm) {
          if (signal.aborted) break;
          if (first < 0) first = clock.now() - t0;
          written += c.length;
          if (!child.stdin?.write(c)) {
            // ffplay may die mid-write (a cut): stop waiting for a drain that never comes.
            await Promise.race([
              new Promise<void>((r) => child.stdin?.once("drain", () => r())),
              exited,
            ]);
          }
          if (pipeErr) throw pipeErr;
        }
      } catch (e) {
        if (!signal.aborted) {
          kill();
          throw e;
        }
      } finally {
        child.stdin?.end();
      }
      const code = await exited;
      signal.removeEventListener("abort", kill);
      const cut = signal.aborted;
      if (!cut && code !== 0) throw new Error(`ffplay exited ${code}: ${err.trim()}`);
      const total = clock.now() - t0;
      const heardMs = cut
        ? Math.min(Math.round(written / BYTES_PER_MS), Math.max(0, Math.round(total - first)))
        : Math.round(written / BYTES_PER_MS);
      return {
        cut,
        firstSoundMs: Math.max(0, Math.round(first)),
        totalMs: Math.round(total),
        heardMs,
      };
    },
  };
}
