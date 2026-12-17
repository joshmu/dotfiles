#!/usr/bin/env bun
// voiced: the hands-free voice loop's audio side. It owns the mic, the
// endpointer, STT, TTS, playback, the half-duplex gate and the single-owner mic
// lock, and talks NDJSON on stdin/stdout (protocol.ts). It knows nothing about
// the session it serves.
//
//   bun voiced.ts [--input mic[:<device>]|<file.wav>] [--sink speaker|null|file:<dir>]
//                 [--clock real|fast] [--trace <file.jsonl>] [--trace-text]
//                 [--ep abs_on=..,hang_ms=..] [--owner <label>]
//   bun voiced.ts --measure <s> [--summary]     40 ms RMS of the input as an .rms trace
//
// Every flag is also an env var: VOICED_INPUT, VOICED_SINK, VOICED_CLOCK,
// VOICED_TRACE, VOICED_TRACE_TEXT=1, VOICED_EP, VOICED_OWNER. Others:
// VOICED_TTS, VOICED_STT(_FIXTURE), VOICED_LOCK
// (the lock file, default ~/.claude/.toggles/convo-active).
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHUNK_MS, Endpointer, epToSnake, parseEpOverrides, type EpConfig } from "./endpointer";
import { onHeadphones } from "./output";
import { MAC_DEFAULTS } from "./ep-config";
import {
  DEFAULT_DEVICE,
  openCapture,
  rms,
  SilenceProbe,
  wavHeader,
  type Capture,
  type Clock as ClockKind,
} from "./capture";
import { ConfigError, loadEngines, type Engines } from "./engines";
import { fastClock, parseSink, realClock, type Clock, type Sink } from "./playback";
import {
  encode,
  isInterruption,
  LineSplitter,
  normalise,
  parseCmd,
  PROTOCOL_VERSION,
  SHORT_OK,
  wordCount,
  type Cmd,
  type Ev,
  type ExitReason,
  type State,
} from "./protocol";

export interface Options {
  input: string;
  clock: ClockKind;
  ep: EpConfig;
  measure: number | null;
  summary: boolean;
  owner: string;
  sink: string;
  trace: string | null;
  traceText: boolean;
  /** Re-transcribe the utterance so far while Josh talks and emit `partial` events. */
  partials: boolean;
  /** Talking cuts a reply: `auto` only while it plays in headphones. */
  barge: "auto" | "on" | "off";
  lock: string;
}

export const DEFAULT_LOCK = join(homedir(), ".claude/.toggles/convo-active");
/** After playback, nothing is judged for this long (the speaker tail). */
export const GUARD_MS = 300;
/** Two misses in a row end the mode (HUB_CONV_MAX_MISSES). */
export const MAX_MISSES = 2;
/** For the "heard" note on a cut reply: Phonon Harper's pace, about 70 ms a character. */
export const MS_PER_CHAR = 70;
/** How much new audio (ms) between partial transcripts. */
export const PARTIAL_MS = 1000;
/** Voiced time over a reply before it is checked for words, and the time between checks. */
export const BARGE_MS = 280;
export const BARGE_CHECK_MS = 200;

export function parseArgs(argv: string[], env: Record<string, string | undefined>): Options {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (k === "summary" || k === "trace-text" || k === "partials") {
      flags.set(k ?? "", "1");
    } else if (inline !== undefined) {
      flags.set(k ?? "", inline);
    } else {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${k} needs a value`);
      flags.set(k ?? "", v);
    }
  }
  const known = new Set([
    "input",
    "clock",
    "ep",
    "measure",
    "summary",
    "owner",
    "sink",
    "trace",
    "trace-text",
    "partials",
    "barge",
  ]);
  for (const k of flags.keys()) if (!known.has(k)) throw new Error(`unknown flag --${k}`);
  const clock = (flags.get("clock") ?? env.VOICED_CLOCK ?? "real") as ClockKind;
  if (clock !== "real" && clock !== "fast") throw new Error(`--clock must be real or fast`);
  const barge = (flags.get("barge") ?? env.VOICED_BARGE ?? "auto") as Options["barge"];
  if (!["auto", "on", "off"].includes(barge)) throw new Error(`--barge must be auto, on or off`);
  const m = flags.get("measure");
  const measure = m === undefined ? null : Number(m);
  if (measure !== null && !(measure > 0)) throw new Error(`--measure needs seconds > 0`);
  return {
    input: flags.get("input") || env.VOICED_INPUT || `mic:${DEFAULT_DEVICE}`,
    clock,
    ep: parseEpOverrides(flags.get("ep") ?? env.VOICED_EP, MAC_DEFAULTS),
    measure,
    summary: flags.has("summary"),
    owner: flags.get("owner") ?? env.VOICED_OWNER ?? "unknown",
    sink: flags.get("sink") || env.VOICED_SINK || "speaker",
    trace: flags.get("trace") || env.VOICED_TRACE || null,
    traceText: flags.has("trace-text") || env.VOICED_TRACE_TEXT === "1",
    partials: flags.has("partials") || env.VOICED_PARTIALS === "1",
    barge,
    lock: env.VOICED_LOCK || DEFAULT_LOCK,
  };
}

export interface MeasureResult {
  chunks: number;
  rms: number[];
  micSilent: boolean;
  min: number;
  median: number;
  p95: number;
  max: number;
}

/** Reads `seconds` of input (or the whole file) and returns each chunk's RMS. */
export async function measure(
  input: string,
  seconds: number,
  clock: ClockKind,
): Promise<MeasureResult> {
  const cap = openCapture(input, clock);
  const probe = new SilenceProbe();
  const out: number[] = [];
  const want = Math.round((seconds * 1000) / CHUNK_MS);
  try {
    while (out.length < want) {
      const c = await cap.next();
      if (!c) break;
      out.push(rms(c));
      if (probe.feed(c) === true) break;
    }
  } finally {
    cap.close();
  }
  if (!out.length) {
    const err = (cap as { stderr?: string }).stderr?.trim();
    throw new Error(`no audio from ${cap.source}${err ? `: ${err}` : ""}`);
  }
  const sorted = [...out].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    chunks: out.length,
    rms: out,
    micSilent: probe.decided === true,
    min: sorted[0] ?? 0,
    median: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

// ---- the mic lock ---------------------------------------------------------

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Takes the lock (O_EXCL), taking over a stale one. Returns the live owner on refusal. */
export function takeLock(path: string, owner: string): { ok: true } | { ok: false; owner: string } {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(
        fd,
        JSON.stringify({ pid: process.pid, owner, since: new Date().toISOString() }) + "\n",
      );
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let held: { pid?: number; owner?: string } = {};
      try {
        held = JSON.parse(readFileSync(path, "utf8"));
      } catch {}
      if (typeof held.pid === "number" && held.pid !== process.pid && alive(held.pid)) {
        return { ok: false, owner: held.owner ?? `pid ${held.pid}` };
      }
      try {
        unlinkSync(path);
      } catch {}
    }
  }
  return { ok: false, owner: "unknown" };
}

export function dropLock(path: string): void {
  try {
    const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
    if (held.pid === process.pid) unlinkSync(path);
  } catch {}
}

// ---- the loop -------------------------------------------------------------

export interface TurnTiming {
  speech_ms: number;
  ep_ms: number;
  stt_ms: number;
  turn_ms?: number;
  first_sound_ms?: number;
}

/** The last whole sentence of `text` within its first `chars` characters: what was heard of a cut reply. */
export function heardPrefix(text: string, chars: number): string {
  // A sentence ends at . ? or ! followed by a space or the end ("file.txt" does not).
  let heard = "";
  let end = 0;
  for (const sentence of text.split(/(?<=[.?!])\s+/)) {
    const at = text.indexOf(sentence, end);
    end = at + sentence.length;
    if (!/[.?!]$/.test(sentence) || end > chars) break;
    heard = sentence;
  }
  return heard;
}

export class Voiced {
  state: State = "held";
  why: string | undefined = "starting";
  busy = false;
  misses = 0;
  overlap = 0;
  turns: TurnTiming[] = [];
  private ep: Endpointer | null = null;
  private buf: Uint8Array[] = [];
  private judged = 0;
  private speakCtl: AbortController | null = null;
  private speakDone: Promise<void> = Promise.resolve();
  /** A listen or hold that came while speaking: it replaces the speak's `after`. */
  private pendingAfter: { after: "listen" | "hold"; why?: string } | null = null;
  private guardUntil = -1;
  private wakers: (() => void)[] = [];
  private uttAt = -1;
  private sttN = 0;
  private partialAt = 0;
  private partialBusy = false;
  /** Judges the mic while a reply plays, when talking may cut it. */
  private bargeEp: Endpointer | null = null;
  private bargeAt = 0;
  private bargeBusy = false;
  private exiting = false;
  private readonly probe = new SilenceProbe();

  constructor(
    readonly opts: Options,
    readonly cap: Capture,
    readonly engines: Engines,
    readonly sink: Sink,
    readonly clock: Clock,
    readonly out: (line: string) => void,
    readonly onExit: (reason: ExitReason, code: number) => void,
  ) {}

  emit(e: Ev): void {
    this.out(encode(e));
    this.trace({ ...e });
  }

  trace(o: Record<string, unknown>): void {
    if (!this.opts.trace) return;
    if (!this.opts.traceText) {
      for (const k of ["text", "heard"]) if (k in o) o[k] = `<${String(o[k]).length} chars>`;
    }
    appendFileSync(
      this.opts.trace,
      JSON.stringify({ t: Math.round(this.clock.now()), ...o }) + "\n",
    );
  }

  private setState(s: State, why?: string): void {
    if (this.state === s && this.why === why) return;
    this.state = s;
    this.why = why;
    this.emit(why ? { ev: "state", s, why } : { ev: "state", s });
    for (const w of this.wakers.splice(0)) w();
  }

  get judging(): boolean {
    return this.state === "armed" || this.state === "hearing";
  }

  /** The mic is judged under the reply: headphones, and nothing has put listening on hold. */
  private get bargeOpen(): boolean {
    return (
      this.state === "speaking" && this.bargeEp !== null && this.pendingAfter?.after !== "hold"
    );
  }

  private async openBarge(ctl: AbortController): Promise<void> {
    const { barge } = this.opts;
    if (barge === "off" || (barge === "auto" && !(await onHeadphones()))) return;
    if (this.speakCtl !== ctl || this.state !== "speaking") return;
    this.newBargeEp();
    for (const w of this.wakers.splice(0)) w();
  }

  private newBargeEp(): void {
    this.bargeEp = new Endpointer(this.opts.ep);
    this.bargeAt = 0;
    this.buf = [];
  }

  private judgeBarge(c: Uint8Array): void {
    const ep = this.bargeEp;
    if (!ep) return;
    const level = rms(c);
    this.buf.push(c);
    const r = ep.feed(level);
    if (++this.judged % 3 === 0) this.emit({ ev: "level", rms: level, floor: ep.floor });
    if (this.speakCtl?.signal.aborted) return;
    if (r !== "more") return this.newBargeEp(); // no interruption in it, or 15 s of quiet: start over
    if (!ep.onset || ep.voicedMs < BARGE_MS || this.bargeBusy) return;
    if (ep.tMs - this.bargeAt < BARGE_CHECK_MS) return;
    this.bargeAt = ep.tMs;
    void this.checkBarge(ep);
  }

  /** Cuts the reply once the sound over it is an interruption: typing and coughs are as loud as speech. */
  private async checkBarge(ep: Endpointer): Promise<void> {
    this.bargeBusy = true;
    try {
      const text = await this.soFar(ep);
      if (this.bargeEp === ep && isInterruption(text)) this.speakCtl?.abort();
    } catch {
      // Not transcribed: the reply plays on.
    } finally {
      this.bargeBusy = false;
    }
  }

  private takeAfter(): { after: "listen" | "hold"; why?: string } | null {
    const p = this.pendingAfter;
    this.pendingAfter = null;
    return p;
  }

  /** Listens after a reply. Speech that began under it carries on as the same utterance. */
  private resume(): void {
    const ep = this.bargeEp;
    this.bargeEp = null;
    if (!ep?.onset) return this.arm();
    this.ep = ep;
    this.partialAt = 0;
    this.setState("hearing");
  }

  private arm(): void {
    this.cap.flush(); // mic frames queued while not judging are stale
    this.ep = new Endpointer(this.opts.ep);
    this.buf = [];
    this.partialAt = 0;
    this.setState("armed");
  }

  /** Reads input for good. A file is only read while judging (it is the room while
   * listening), the mic always (else ffmpeg blocks), dropping what is not judged. */
  async readLoop(): Promise<void> {
    const file = !this.opts.input.startsWith("mic");
    let n = 0;
    while (!this.exiting) {
      if (file && !this.judging && !this.bargeOpen) {
        await new Promise<void>((r) => this.wakers.push(r));
        continue;
      }
      const c = await this.cap.next();
      if (this.exiting) return;
      if (!c) return this.exit("input_end");
      if (this.opts.clock === "fast") {
        this.clock.advance(CHUNK_MS);
        if (++n % 25 === 0) await new Promise((r) => setImmediate(r));
      }
      if (this.probe.feed(c) === true) return this.exit("mic_silent");
      if (this.bargeOpen) {
        this.judgeBarge(c);
        continue;
      }
      if (!this.judging) continue;
      if (this.state === "speaking" || this.clock.now() < this.guardUntil) this.overlap++;
      await this.judge(c);
    }
  }

  private async judge(c: Uint8Array): Promise<void> {
    const ep = this.ep;
    if (!ep) return;
    const level = rms(c);
    this.buf.push(c);
    const r = ep.feed(level);
    if (this.opts.trace) this.trace({ rms: level, s: this.state });
    if (++this.judged % 3 === 0) this.emit({ ev: "level", rms: level, floor: ep.floor });
    if (this.state === "armed" && ep.onset) this.setState("hearing");
    else if (this.state === "hearing" && !ep.onset) this.setState("armed");
    if (r === "none") {
      if (this.busy) return this.arm(); // the session is working: silence ends nothing
      return this.exit("no_speech");
    }
    if (r === "end" || r === "max") return this.finish(ep, r);
    if (
      this.opts.partials &&
      this.state === "hearing" &&
      !this.partialBusy &&
      ep.tMs - this.partialAt >= PARTIAL_MS
    ) {
      this.partialAt = ep.tMs;
      void this.partial(ep);
    }
  }

  /** What `ep` has heard since its onset, transcribed. */
  private async soFar(ep: Endpointer): Promise<string> {
    const pcm = Buffer.concat(this.buf.slice(ep.span().start / CHUNK_MS));
    const wav = join(tmpdir(), `voiced-${process.pid}-p${++this.sttN}.wav`);
    try {
      writeFileSync(wav, Buffer.concat([wavHeader(pcm.length), pcm]));
      return (await this.engines.stt.transcribe(wav)).text.trim();
    } finally {
      try {
        unlinkSync(wav);
      } catch {}
    }
  }

  /** A live preview of the utterance; dropped once that utterance is over. */
  private async partial(ep: Endpointer): Promise<void> {
    this.partialBusy = true;
    try {
      const text = await this.soFar(ep);
      if (text && this.ep === ep && !this.exiting) this.emit({ ev: "partial", text });
    } catch {
      // A partial is a preview: the final transcript reports its own errors.
    } finally {
      this.partialBusy = false;
    }
  }

  private async finish(ep: Endpointer, r: "end" | "max"): Promise<void> {
    this.setState("transcribing");
    const span = ep.span();
    const pcm = Buffer.concat(this.buf.slice(span.start / CHUNK_MS, span.stop / CHUNK_MS));
    const timing: TurnTiming = {
      speech_ms: Math.max(0, (r === "end" ? ep.lastVoicedEnd : ep.tMs) - ep.onsetAt),
      ep_ms: r === "end" ? ep.tMs - ep.lastVoicedEnd : 0,
      stt_ms: 0,
    };
    this.ep = null;
    const wav = join(tmpdir(), `voiced-${process.pid}-${++this.sttN}.wav`);
    let text = "";
    let engine = this.engines.stt.engine;
    try {
      writeFileSync(wav, Buffer.concat([wavHeader(pcm.length), pcm]));
      const t0 = performance.now();
      const res = await this.engines.stt.transcribe(wav);
      timing.stt_ms = Math.round(performance.now() - t0);
      text = res.text.trim();
      engine = res.engine;
    } catch (e) {
      this.emit({ ev: "error", where: "stt", msg: (e as Error).message });
      return this.miss("stt_error");
    } finally {
      try {
        unlinkSync(wav);
      } catch {}
    }
    if (this.exiting) return;
    const words = wordCount(text);
    if (!words) return this.miss("empty");
    if (words < 2 && !SHORT_OK.has(normalise(text))) return this.miss("short");
    this.misses = 0;
    this.turns.push(timing);
    this.uttAt = this.clock.now();
    this.emit({
      ev: "utterance",
      text,
      words,
      ep: r,
      ms: { speech: timing.speech_ms, ep: timing.ep_ms, stt: timing.stt_ms },
      engine,
    });
    this.setState("held", "sent");
  }

  private miss(why: "empty" | "short" | "stt_error"): void {
    if (this.exiting) return;
    // While the session works, a miss is noise in the room, not a conversation drifting off.
    const counted = !this.busy;
    if (counted) this.misses++;
    this.emit({ ev: "miss", why, misses: this.misses, counted });
    if (this.misses >= MAX_MISSES) return this.exit("misses");
    this.arm();
  }

  handle(cmd: Cmd): void {
    if (this.exiting) return;
    switch (cmd.cmd) {
      case "listen":
        this.busy = cmd.busy === true;
        if (this.state === "speaking") this.pendingAfter = { after: "listen" };
        if (this.state === "speaking" || this.state === "transcribing" || this.judging) return;
        return this.arm();
      case "hold":
        if (this.state === "speaking") this.pendingAfter = { after: "hold", why: cmd.why };
        if (this.state === "speaking" || this.state === "transcribing") return;
        this.ep = null;
        return this.setState("held", cmd.why);
      case "speak":
        void this.speak(cmd.id, cmd.text, cmd.after ?? "listen", cmd.barge !== false);
        return;
      case "stop":
        if (this.state === "speaking") this.speakCtl?.abort();
        return;
      case "quit":
        return this.exit("quit");
    }
  }

  private async speak(
    id: string,
    raw: string,
    after: "listen" | "hold",
    barge: boolean,
  ): Promise<void> {
    // A speak while speaking cancels the earlier one.
    this.speakCtl?.abort();
    await this.speakDone;
    if (this.exiting) return;
    const ctl = new AbortController();
    this.speakCtl = ctl;
    this.pendingAfter = null;
    let done!: () => void;
    this.speakDone = new Promise((r) => (done = r));
    const turn = this.uttAt >= 0 ? this.turns[this.turns.length - 1] : undefined;
    if (turn && turn.turn_ms === undefined)
      turn.turn_ms = Math.round(this.clock.now() - this.uttAt);
    this.uttAt = -1;
    try {
      const text = this.engines.speakable(raw);
      this.ep = null;
      this.bargeEp = null;
      this.setState("speaking");
      if (barge) void this.openBarge(ctl);
      this.emit({ ev: "speaking", id, text });
      let cut = false;
      let first = 0;
      let total = 0;
      let heardMs = 0;
      if (text) {
        try {
          const p = await this.sink.play(id, this.engines.pcmStream(text, ctl.signal), ctl.signal);
          cut = p.cut;
          first = p.firstSoundMs;
          total = p.totalMs;
          heardMs = p.heardMs;
        } catch (e) {
          if (!ctl.signal.aborted) {
            this.emit({ ev: "error", where: "tts", msg: (e as Error).message });
          }
          cut = ctl.signal.aborted;
        }
      }
      if (this.exiting) return;
      if (turn && turn.first_sound_ms === undefined) turn.first_sound_ms = first;
      const heard = heardPrefix(text, cut ? heardMs / MS_PER_CHAR : text.length);
      this.emit({ ev: "spoken", id, cut, heard, ms: { first_sound: first, total } });
      if (this.speakCtl !== ctl) return; // a newer speak took over
      this.speakCtl = null;
      if (cut) {
        // Barge-in, keyed or spoken. A listen sent meanwhile (Claude still works) set busy itself.
        if (this.takeAfter()?.after !== "listen") this.busy = false;
        return this.resume();
      }
      if (text) {
        this.guardUntil = this.clock.now() + GUARD_MS;
        await this.clock.sleep(GUARD_MS).catch(() => {});
      }
      if (this.exiting || this.state !== "speaking") return;
      const override = this.takeAfter();
      const next: { after: "listen" | "hold"; why?: string } = override ?? { after };
      if (next.after === "hold") return this.setState("held", next.why ?? "spoken");
      // A reply's own "listen": the session is idle. A listen sent meanwhile set busy itself.
      if (!override) this.busy = false;
      this.resume();
    } finally {
      done();
    }
  }

  exit(reason: ExitReason, owner?: string): void {
    if (this.exiting) return;
    this.exiting = true;
    this.speakCtl?.abort();
    this.emit(owner ? { ev: "exit", reason, owner } : { ev: "exit", reason });
    this.trace({ summary: { duplex_overlap: this.overlap, turns: this.turns } });
    for (const w of this.wakers.splice(0)) w();
    const code = reason === "error" ? 1 : reason === "mic_silent" ? 3 : reason === "busy" ? 4 : 0;
    this.onExit(reason, code);
  }
}

// ---- main -----------------------------------------------------------------

const say = (e: Ev) => process.stdout.write(encode(e));

async function runMeasure(opts: Options, seconds: number): Promise<number> {
  let r: MeasureResult;
  try {
    r = await measure(opts.input, seconds, opts.clock);
  } catch (e) {
    process.stderr.write(`voiced: ${(e as Error).message}\n`);
    say({ ev: "error", where: "capture", msg: (e as Error).message });
    return 1;
  }
  const { rms: values, ...stats } = r;
  if (opts.summary) {
    process.stdout.write(
      JSON.stringify({ ev: "measure", input: opts.input, ...stats, ep: epToSnake(opts.ep) }) + "\n",
    );
  } else {
    process.stdout.write(
      `# source: voiced --measure ${seconds} ${opts.input} ${new Date().toISOString()}\n`,
    );
    process.stdout.write(values.join("\n") + "\n");
    process.stderr.write(`voiced: ${JSON.stringify(stats)}\n`);
  }
  if (r.micSilent) {
    process.stderr.write(
      "voiced: the first 2 s were exact zeros: microphone permission is probably denied for this terminal app\n",
    );
    return 3;
  }
  return 0;
}

async function runLoop(opts: Options): Promise<number> {
  const clock = opts.clock === "fast" ? fastClock() : realClock();
  let sink: Sink;
  let engines: Engines;
  try {
    sink = parseSink(opts.sink, clock);
    engines = await loadEngines(process.env);
  } catch (e) {
    say({ ev: "error", where: "config", msg: (e as Error).message });
    say({ ev: "exit", reason: "error" });
    return e instanceof ConfigError ? 2 : 1;
  }
  const lock = takeLock(opts.lock, opts.owner);
  if (!lock.ok) {
    say({ ev: "exit", reason: "busy", owner: lock.owner });
    return 4;
  }
  let finished!: (code: number) => void;
  const result = new Promise<number>((r) => (finished = r));
  let cap: Capture | null = null;
  let v: Voiced | null = null;
  const cleanup = () => {
    dropLock(opts.lock);
    cap?.close();
  };
  process.on("exit", () => dropLock(opts.lock));
  const stopNow = (code: number) => {
    if (v) v.exit(code ? "error" : "quit");
    else {
      cleanup();
      process.exit(code);
    }
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => stopNow(0));
  process.on("uncaughtException", (e) => {
    process.stderr.write(`voiced: ${e.stack ?? e}\n`);
    stopNow(1);
  });
  try {
    // Warm the TTS worker so the first reply skips the model load.
    if (engines.tts === "phonon" || engines.tts === "kokoro") {
      for await (const _ of engines.pcmStream("Ready.", AbortSignal.timeout(60_000))) void _;
    }
    cap = openCapture(opts.input, opts.clock);
  } catch (e) {
    say({ ev: "error", where: "config", msg: (e as Error).message });
    say({ ev: "exit", reason: "error" });
    cleanup();
    return 1;
  }
  if (opts.trace) mkdirSync(dirname(opts.trace), { recursive: true });
  const vv = new Voiced(
    opts,
    cap,
    engines,
    sink,
    clock,
    (line) => process.stdout.write(line),
    (_reason, code) => {
      cleanup();
      finished(code);
    },
  );
  v = vv;
  vv.emit({
    ev: "ready",
    v: PROTOCOL_VERSION,
    pid: process.pid,
    input: cap.source,
    stt: engines.stt.engine,
    tts: engines.tts,
    ep: epToSnake(opts.ep),
  });
  const split = new LineSplitter();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (piece: string) => {
    for (const line of split.push(piece)) {
      try {
        vv.handle(parseCmd(line));
      } catch (e) {
        vv.emit({ ev: "error", where: "config", msg: `bad command: ${(e as Error).message}` });
      }
    }
  });
  process.stdin.on("end", () => vv.exit("eof"));
  vv.readLoop().catch((e) => {
    process.stderr.write(`voiced: ${(e as Error).stack ?? e}\n`);
    vv.emit({ ev: "error", where: "capture", msg: (e as Error).message });
    vv.exit("error");
  });
  return result;
}

async function main(): Promise<number> {
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2), process.env);
  } catch (e) {
    say({ ev: "error", where: "config", msg: String((e as Error).message) });
    return 2;
  }
  if (opts.measure !== null) return runMeasure(opts, opts.measure);
  return runLoop(opts);
}

if (import.meta.main) process.exit(await main());
