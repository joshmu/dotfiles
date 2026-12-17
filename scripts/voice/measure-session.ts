#!/usr/bin/env bun
// The guided Mac measuring run (about 4 minutes at the desk). It keeps 40 ms
// loudness numbers only, never audio, and writes labelled .rms traces:
//   macbook-room.rms        quiet room                      expect none
//   macbook-speech-N.rms    one prompted sentence each      expect end (auto label)
//   macbook-typing.rms      typing on the keyboard          expect none
//   macbook-tail-N.rms      from 300 ms after a spoken reply ends (the guard)  expect none
//   macbook-reply-N.levels  the levels while the reply plays (speaker bleed, for later echo work)
// then runs sweep.ts over them and prints the Mac thresholds it picks.
//
//   bun measure-session.ts [--out <dir>] [--input mic[:<device>]|<file.wav>] [--clock real|fast] [--yes]
//
// The reply is rendered by the Phonon worker (the bridge's tts.ts) before the
// mic opens and played with ffplay under the shared TTS lock. --input and
// --clock fast replace the mic for tests; --yes skips the Enter prompts;
// VOICED_SINK=null skips playback (the tail is then just more room).
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CHUNK_MS } from "./endpointer";
import { MAC_DEFAULTS } from "./ep-config";
import {
  DEFAULT_DEVICE,
  openCapture,
  rms,
  SilenceProbe,
  type Capture,
  type Clock,
} from "./capture";
import { autoLabel, formatTrace, padFloor } from "./traces";
import { loadTraces, sweep, table } from "./sweep";

export const SENTENCES = [
  "What's on my calendar today ... and has anything moved?",
  "Can you check the build ... then tell me if it passed.",
  "Yes.",
  "Open the notes from yesterday ... the ones about the endpointer.",
  "Hmm, let me think ... actually, summarise the last reply.",
  "Thanks, that's all for now.",
];
const REPLY =
  "Sure. Your next meeting is at three, and the weather looks clear for the rest of the afternoon. I'll keep an eye on the build.";
const ROOM_S = 25;
const TYPING_S = 25;
const SENTENCE_S = 9;
const READY_MS = 1200;
const TAIL_S = 8;
const GUARD_MS = 300;

interface Args {
  out: string;
  input: string;
  clock: Clock;
  yes: boolean;
  sink: string;
}

function parse(argv: string[]): Args {
  const get = (k: string) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    out: get("out") ?? join(import.meta.dir, "test/ep_traces"),
    input: get("input") ?? process.env.VOICED_INPUT ?? `mic:${DEFAULT_DEVICE}`,
    clock: (get("clock") ?? process.env.VOICED_CLOCK ?? "real") as Clock,
    yes: argv.includes("--yes"),
    sink: process.env.VOICED_SINK ?? "speaker",
  };
}

/** Pulls chunks on demand (a file under the fast clock stays in step with the
 * steps); the mic's chunks queue in the capture between pulls. */
class Recorder {
  levels: number[] = [];
  private probe = new SilenceProbe();
  ended = false;
  constructor(private cap: Capture) {}
  get silent() {
    return this.probe.decided;
  }
  get index() {
    return this.levels.length;
  }
  private async pullOne(): Promise<boolean> {
    if (this.ended) return false;
    const c = await this.cap.next();
    if (!c) {
      this.ended = true;
      return false;
    }
    this.levels.push(rms(c));
    this.probe.feed(c);
    return true;
  }
  /** Takes `ms` more audio (a file input: until it runs out). */
  async waitAudio(ms: number): Promise<void> {
    for (let n = Math.round(ms / CHUNK_MS); n > 0 && (await this.pullOne()); n--);
  }
  /** Takes audio until `p` settles. */
  async waitFor(p: Promise<unknown>): Promise<void> {
    let done = false;
    void p.finally(() => {
      done = true;
    });
    while (!done && (await this.pullOne()));
    await p;
  }
  /** Forgets mic audio that queued while a prompt waited for Enter. */
  flush() {
    this.cap.flush();
  }
  close() {
    this.cap.close();
  }
}

const say = (s: string) => process.stdout.write(`${s}\n`);

async function enter(a: Args, msg: string, rec?: Recorder): Promise<void> {
  if (a.yes) say(msg);
  else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await new Promise<void>((res) => rl.question(`${msg} [Enter] `, () => res()));
    rl.close();
  }
  rec?.flush();
}

async function renderReply(dir: string): Promise<string | null> {
  const bridge =
    process.env.VOICED_BRIDGE_DIR ?? join(homedir(), "code/mosaico/projects/hub/bridge");
  const mod = join(bridge, "tts.ts");
  if (!existsSync(mod)) {
    say(`(no ${mod}: the tail step runs without a reply)`);
    return null;
  }
  process.env.BRIDGE_TTS = "phonon";
  const tts = (await import(mod)) as {
    synthesize: (text: string, out: string, signal: AbortSignal) => Promise<unknown>;
  };
  const out = join(dir, "reply.wav");
  await tts.synthesize(REPLY, out, new AbortController().signal);
  return out;
}

async function play(wav: string): Promise<void> {
  const lock = process.env.CLAUDE_TTS_LOCK ?? "/tmp/claude-tts.lock";
  const p = Bun.spawn(
    ["/usr/bin/lockf", "-k", lock, "ffplay", "-nodisp", "-autoexit", "-loglevel", "error", wav],
    {
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  await p.exited;
}

export async function run(a: Args): Promise<number> {
  const work = mkdtempSync(join(tmpdir(), "voice-measure-"));
  say(
    "Measuring the MacBook mic for the voice endpointer. Only loudness numbers are kept, no audio.",
  );
  say(`Traces go to ${a.out}`);
  const reply = a.sink === "null" ? null : await renderReply(work);

  // Mic check: 3 s. All-zero frames mean macOS denied the mic to this terminal app.
  await enter(
    a,
    "\nStep 1/5, mic check (3 s): stay quiet. macOS may ask to allow the microphone; click Allow.",
  );
  const cap = openCapture(a.input, a.clock);
  const rec = new Recorder(cap);
  await rec.waitAudio(3000);
  if (rec.silent === true || rec.index === 0) {
    rec.close();
    const err = (cap as { stderr?: string }).stderr?.trim();
    say(
      rec.index === 0
        ? `No audio arrived from ${cap.source}${err ? `: ${err}` : ""}.`
        : "The mic gives only exact zeros: the microphone permission is denied for this terminal app.",
    );
    say(
      "Open System Settings > Privacy & Security > Microphone, turn on your terminal app (Ghostty), then run this again.",
    );
    return 3;
  }
  const check = rec.levels.slice(4);
  say(`  mic OK: room level ${Math.min(...check)}-${Math.max(...check)}`);

  const traces: { file: string; text: string }[] = [];
  const room = MAC_DEFAULTS;

  await enter(a, `\nStep 2/5, room (${ROOM_S} s): stay quiet, no typing.`, rec);
  let i0 = rec.index;
  await rec.waitAudio(ROOM_S * 1000);
  traces.push({
    file: "macbook-room.rms",
    text: formatTrace(
      {
        expect: "none",
        source: `MacBook Pro mic via ffmpeg, ${ROOM_S} s of the quiet room at the desk`,
      },
      rec.levels.slice(i0),
    ),
  });

  await enter(
    a,
    `\nStep 3/5, speech: ${SENTENCES.length} sentences. Each one: wait for "NOW", say it once at your normal volume,\n` +
      `pause for about a second where you see "...", then stay quiet until the next one.`,
    rec,
  );
  for (const [n, s] of SENTENCES.entries()) {
    say(`\n  (${n + 1}/${SENTENCES.length}) get ready...`);
    i0 = rec.index;
    await rec.waitAudio(READY_MS);
    say(`  NOW: "${s}"`);
    await rec.waitAudio(SENTENCE_S * 1000 - READY_MS);
    const clip = rec.levels.slice(i0);
    const label = autoLabel(clip, room.hangMs);
    if (!label) {
      say("  (no speech heard in that one; skipped)");
      continue;
    }
    const needMs = label.speech.stop + room.hangMs + 600;
    const padMs = Math.max(0, needMs - clip.length * CHUNK_MS);
    // Pad with the clip's quiet level: the tail may still be speech (a late start).
    const pad = padMs && !label.truncated ? padFloor(clip, padMs, label.floor) : [];
    traces.push({
      file: `macbook-speech-${n + 1}.rms`,
      text: formatTrace(
        {
          expect: label.truncated ? undefined : label.expect,
          source: `MacBook Pro mic via ffmpeg, Josh at the desk reading "${s}"`,
          speech: `${label.speech.start}..${label.speech.stop}`,
          label: `auto (first cluster of 2+ chunks above ${label.threshold}, ${label.clusters} cluster${label.clusters === 1 ? "" : "s"})`,
          xfail: label.truncated
            ? "the clip ended mid-speech (a late start); no END to judge"
            : undefined,
          pad: pad.length ? String(pad.length) : undefined,
        },
        [...clip, ...pad],
      ),
    });
  }

  await enter(
    a,
    `\nStep 4/5, typing (${TYPING_S} s): type normally on the MacBook keyboard (anything; it goes nowhere).`,
    rec,
  );
  i0 = rec.index;
  await rec.waitAudio(TYPING_S * 1000);
  traces.push({
    file: "macbook-typing.rms",
    text: formatTrace(
      {
        expect: "none",
        source: `MacBook Pro mic via ffmpeg, ${TYPING_S} s of typing on the built-in keyboard`,
      },
      rec.levels.slice(i0),
    ),
  });

  await enter(
    a,
    "\nStep 5/5, speaker tail: two short spoken replies play on the speakers. Stay quiet.",
    rec,
  );
  for (const n of [1, 2]) {
    const start = rec.index;
    if (reply) await rec.waitFor(play(reply));
    else await rec.waitAudio(5000);
    const end = rec.index;
    await rec.waitAudio(GUARD_MS);
    i0 = rec.index;
    await rec.waitAudio(TAIL_S * 1000);
    traces.push({
      file: `macbook-tail-${n}.rms`,
      text: formatTrace(
        {
          expect: "none",
          source: `MacBook Pro mic via ffmpeg, from ${GUARD_MS} ms after a Phonon Harper reply ended on the MacBook speakers (the half-duplex guard)`,
        },
        rec.levels.slice(i0),
      ),
    });
    traces.push({
      file: `macbook-reply-${n}.levels`,
      text: formatTrace(
        {
          source:
            "MacBook Pro mic levels while the Phonon reply played on the MacBook speakers (not judged)",
        },
        rec.levels.slice(start, end),
      ),
    });
  }
  rec.close();

  mkdirSync(a.out, { recursive: true });
  for (const t of traces) writeFileSync(join(a.out, t.file), t.text);
  say(`\nWrote ${traces.length} files to ${a.out}`);
  const res = sweep(loadTraces(a.out, "macbook-"));
  say(table(res));
  say(
    res.pick
      ? `Mac thresholds: abs_on=${res.pick.absOn} abs_off=${res.pick.absOff} (passing abs_on ${res.range?.lo}-${res.range?.hi})`
      : "No abs_on/abs_off pair passes every trace; the failing column says which.",
  );
  say("Done. You can close this.");
  return 0;
}

if (import.meta.main) process.exit(await run(parse(process.argv.slice(2))));
