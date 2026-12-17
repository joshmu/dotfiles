// V1: the voiced loop, headless. Fixture WAVs are the room while listening
// (--input), replies go to a file sink, the clock is virtual, and nothing is
// played or recorded. Real STT (Handy) where the transcript matters, fixture
// STT where it doesn't; the lock is a temp file, never the real toggle.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heardPrefix } from "./voiced";
import { normalise, LineSplitter } from "./protocol";
import { clipPath, conversation, haveFixtures, ROOM_RMS } from "./test/make-fixtures";
import { Pcm } from "./test/synth";

const VOICED = join(import.meta.dir, "voiced.ts");
const HANDY = "/Applications/Handy.app/Contents/MacOS/handy";
const hasHandy = existsSync(HANDY) && haveFixtures();
let dir = "";
let n = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "voiced-loop-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Ev = Record<string, any>;

/** One voiced child, its events, and an optional auto-responder. */
class Run {
  events: Ev[] = [];
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly exited: Promise<number>;
  readonly lock: string;
  readonly trace: string;
  readonly sink: string;
  private waiters: (() => void)[] = [];
  constructor(
    input: string,
    env: Record<string, string> = {},
    readonly auto?: (e: Ev, r: Run) => void,
    extra: string[] = [],
  ) {
    const id = ++n;
    this.lock = env.VOICED_LOCK ?? join(dir, `lock-${id}`);
    this.trace = join(dir, `trace-${id}.jsonl`);
    this.sink = join(dir, `sink-${id}`);
    this.proc = Bun.spawn(
      [
        "bun",
        VOICED,
        "--input",
        input,
        "--sink",
        `file:${this.sink}`,
        "--trace",
        this.trace,
        ...extra,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          VOICED_CLOCK: "fast",
          VOICED_TTS: "silence",
          VOICED_BARGE: "off",
          VOICED_OWNER: `run-${id}`,
          ...env,
          VOICED_LOCK: this.lock,
        },
      },
    );
    this.exited = this.read().then(() => this.proc.exited);
  }
  private async read() {
    const split = new LineSplitter();
    for await (const c of this.proc.stdout as ReadableStream<Uint8Array>) {
      for (const line of split.push(new TextDecoder().decode(c))) {
        const e = JSON.parse(line) as Ev;
        this.events.push(e);
        this.auto?.(e, this);
        for (const w of this.waiters.splice(0)) w();
      }
    }
    for (const w of this.waiters.splice(0)) w();
  }
  send(cmd: object) {
    const s = this.proc.stdin as import("bun").FileSink;
    s.write(JSON.stringify(cmd) + "\n");
    s.flush();
  }
  async until(pred: (e: Ev) => boolean, ms = 20_000): Promise<Ev> {
    const t0 = Date.now();
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error(`timed out; events: ${this.kinds()}`);
      await Promise.race([new Promise<void>((r) => this.waiters.push(r)), Bun.sleep(200)]);
    }
  }
  of(kind: string) {
    return this.events.filter((e) => e.ev === kind);
  }
  kinds() {
    return this.events
      .filter((e) => e.ev !== "level")
      .map((e) => e.ev + (e.s ? `:${e.s}` : ""))
      .join(" ");
  }
  traceLines(): Ev[] {
    return readFileSync(this.trace, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  }
  summary() {
    return this.traceLines().find((l) => l.summary)?.summary;
  }
}

const wav = (name: string, bytes: Uint8Array) => {
  const f = join(dir, name);
  writeFileSync(f, bytes);
  return f;
};
const lines = (name: string, ...t: string[]) => {
  const f = join(dir, name);
  writeFileSync(f, t.join("\n"));
  return f;
};
/** Answers each utterance with a fixed reply and arms on ready. */
const replier = (reply = "Fine. Done.") => {
  let k = 0;
  return (e: Ev, r: Run) => {
    if (e.ev === "ready") r.send({ cmd: "listen" });
    if (e.ev === "utterance") r.send({ cmd: "speak", id: `t${++k}`, text: reply });
  };
};

const NUM: Record<string, string> = { two: "2", three: "3", four: "4" };
const words = (t: string) =>
  normalise(t)
    .split(" ")
    .map((w) => NUM[w] ?? w);
/** Word error rate by edit distance. */
function wer(ref: string, hyp: string): number {
  const a = words(ref);
  const b = words(hyp);
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return d[a.length]![b.length]! / a.length;
}

describe.skipIf(!hasHandy)("V1 with real STT", () => {
  test("a conversation: 3 utterances (the 600 ms pause holds), each answered, then exit no_speech", async () => {
    const input = wav("conv.wav", conversation(["q1", 3000, "pause", 3000, "q2", 16000]));
    const r = new Run(input, { VOICED_TTS: "phonon" }, replier("Four. Twelve, then."), [
      "--trace-text",
    ]);
    expect(await r.exited).toBe(0);
    const utts = r.of("utterance").map((e) => e.text as string);
    expect(utts.length).toBe(3);
    const want = ["what is two plus two", "tell me the time in london please", "and times three"];
    utts.forEach((u, i) => expect(wer(want[i]!, u)).toBeLessThanOrEqual(0.2));
    expect(r.of("exit")).toEqual([{ ev: "exit", reason: "no_speech" }]);
    expect(readdirSync(r.sink).sort()).toEqual(["t1.wav", "t2.wav", "t3.wav"]);
    expect(statSync(join(r.sink, "t1.wav")).size).toBeGreaterThan(16_000);
    const s = r.summary();
    expect(s.duplex_overlap).toBe(0);
    expect(s.turns.length).toBe(3);
    for (const t of s.turns) {
      expect(t.ep_ms).toBe(1000);
      expect(t.stt_ms).toBeGreaterThan(0);
      expect(t.turn_ms).toBeGreaterThanOrEqual(0);
      expect(t.first_sound_ms).toBeGreaterThanOrEqual(0);
    }
    const ready = r.of("ready")[0]!;
    expect(ready).toMatchObject({ v: 1, stt: "handy", tts: "phonon" });
    expect(ready.ep.abs_on).toBe(540);
  }, 60_000);

  test('"yes" and "stop" are whole turns, not misses', async () => {
    for (const clip of ["yes", "stop"] as const) {
      const r = new Run(wav(`${clip}.wav`, conversation([clip, 16000])), {}, replier());
      await r.exited;
      expect(r.of("miss")).toEqual([]);
      expect(normalise(r.of("utterance")[0]?.text ?? "")).toBe(clip);
      expect(r.of("utterance")[0]?.words).toBe(1);
    }
  }, 30_000);

  test("--partials previews the utterance while it is heard; off, none come", async () => {
    const input = wav("partials.wav", conversation(["pause", 16000]));
    // A real clock: a partial is only kept while its utterance is still being heard.
    const on = new Run(input, { VOICED_CLOCK: "real" }, replier(), ["--partials"]);
    await on.exited;
    const partials = on.of("partial");
    expect(partials.length).toBeGreaterThan(0);
    const said = on.events.findIndex((e) => e.ev === "utterance");
    expect(on.events.findLastIndex((e) => e.ev === "partial")).toBeLessThan(said);
    const off = new Run(input, {}, replier());
    await off.exited;
    expect(off.of("partial")).toEqual([]);
  }, 60_000);

  test("words over a reply cut it and are kept whole; loud noise does not cut it", async () => {
    const reply = "This is a long reply that keeps going while Josh starts to talk. ".repeat(3);
    const auto = (e: Ev, r: Run) => {
      if (e.ev === "ready") r.send({ cmd: "speak", id: "t1", text: reply });
      if (e.ev === "utterance" || (e.ev === "spoken" && !e.cut)) r.send({ cmd: "quit" });
    };
    // A real clock: the words are checked while the reply plays.
    const run = (name: string, bytes: Uint8Array, barge: string) =>
      new Run(wav(name, bytes), { VOICED_CLOCK: "real", VOICED_BARGE: barge }, auto);
    const speech = conversation([1500, "write", 16000]);
    const bursts = new Pcm(7).noise(1500, ROOM_RMS);
    for (let i = 0; i < 6; i++) bursts.noise(400, 1300).noise(200, ROOM_RMS);
    const talk = run("barge.wav", speech, "on");
    const noise = run("barge-noise.wav", bursts.noise(16000, ROOM_RMS).bytes(), "on");
    const off = run("barge-off.wav", speech, "off");
    await Promise.all([talk.exited, noise.exited, off.exited]);
    expect(talk.of("spoken")[0]?.cut).toBe(true);
    expect(normalise(talk.of("utterance")[0]?.text ?? "")).toMatch(/^create a file.*hello/);
    expect(Math.max(...noise.of("level").map((e) => e.rms))).toBeGreaterThan(1000);
    expect(noise.of("spoken")[0]?.cut).toBe(false);
    expect(off.of("spoken")[0]?.cut).toBe(false);
  }, 60_000);

  test("the gated-tool request transcribes", async () => {
    const r = new Run(wav("write.wav", conversation(["write", 16000])), {}, replier());
    await r.exited;
    expect(normalise(r.of("utterance")[0]?.text ?? "")).toContain("hello");
  }, 30_000);
});

describe.skipIf(!haveFixtures())("V1 with fixture STT", () => {
  test("16 s of speech ends at max, 15 s after the onset", async () => {
    const input = wav("long.wav", conversation(["write", "write", "write", "write", 16000]));
    const r = new Run(
      input,
      { VOICED_STT: "fixture", VOICED_STT_FIXTURE: lines("long.txt", "a long one") },
      replier(),
    );
    await r.exited;
    const u = r.of("utterance")[0]!;
    expect(u.ep).toBe("max");
    expect(Math.abs(u.ms.speech - 15000)).toBeLessThanOrEqual(80);
  }, 30_000);

  test("stop mid-speak: spoken cut, armed at once, the WAV truncated", async () => {
    const input = wav("room.wav", new Pcm().noise(30_000, 20).bytes());
    const text = "One two three four. Five six seven eight. Nine ten eleven twelve. Done now.";
    const r = new Run(input, { VOICED_TTS_FAKE: "sentence:250" }, (e, run) => {
      if (e.ev === "ready") run.send({ cmd: "speak", id: "s1", text });
      if (e.ev === "speaking") setTimeout(() => run.send({ cmd: "stop" }), 400);
      if (e.ev === "spoken") run.send({ cmd: "quit" });
    });
    await r.exited;
    const spoken = r.of("spoken")[0]!;
    expect(spoken.cut).toBe(true);
    // One sentence had been handed over when the stop landed; the estimate may round it out.
    expect(["", "One two three four."]).toContain(spoken.heard);
    const after = r.events.slice(r.events.indexOf(spoken));
    expect(after.find((e) => e.ev === "state")).toEqual({ ev: "state", s: "armed" });
    const tl = r.traceLines();
    const tSpoken = tl.find((l) => l.ev === "spoken")!.t;
    const tArmed = tl.find((l) => l.ev === "state" && l.s === "armed" && l.t >= tSpoken)!.t;
    expect(tArmed - tSpoken).toBeLessThanOrEqual(100);
    const full = Math.round(Math.min(40_000, Math.max(1000, text.length * 65)) * 32);
    const size = statSync(join(r.sink, "s1.wav")).size - 44;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(full);
  }, 30_000);

  test("two misses in a row end the mode", async () => {
    const input = wav(
      "misses.wav",
      new Pcm()
        .noise(1000, 20)
        .tone(400, 3000)
        .noise(3000, 20)
        .tone(400, 3000)
        .noise(20_000, 20)
        .bytes(),
    );
    const r = new Run(
      input,
      { VOICED_STT: "fixture", VOICED_STT_FIXTURE: lines("m.txt", "", "uh") },
      replier(),
    );
    expect(await r.exited).toBe(0);
    expect(r.of("miss").map((e) => [e.why, e.misses, e.counted])).toEqual([
      ["empty", 1, true],
      ["short", 2, true],
    ]);
    expect(r.of("exit")[0]?.reason).toBe("misses");
    expect(r.of("utterance")).toEqual([]);
  }, 30_000);

  test("busy listening (Q1): silence ends nothing, misses don't count, stop is a turn", async () => {
    const input = wav(
      "busy.wav",
      new Pcm()
        .noise(17_000, 20)
        .tone(400, 3000)
        .noise(2000, 20)
        .tone(400, 3000)
        .noise(2000, 20)
        .wav(clipPath("stop"))
        .noise(17_000, 20)
        .bytes(),
    );
    const r = new Run(
      input,
      { VOICED_STT: "fixture", VOICED_STT_FIXTURE: lines("b.txt", "", "uh", "Stop.") },
      (e, run) => {
        if (e.ev === "ready" || e.ev === "utterance") run.send({ cmd: "listen", busy: true });
      },
    );
    await r.exited;
    expect(r.of("miss").map((e) => e.counted)).toEqual([false, false]);
    expect(r.of("utterance").map((e) => e.text)).toEqual(["Stop."]);
    expect(r.of("exit")[0]?.reason).toBe("input_end");
  }, 30_000);

  test("all-zero input is mic_silent", async () => {
    const r = new Run(wav("zeros.wav", new Pcm().zeros(4000).bytes()), {}, replier());
    expect(await r.exited).toBe(3);
    expect(r.of("exit")[0]?.reason).toBe("mic_silent");
  }, 30_000);

  test("one mic owner: a second voiced exits busy naming the first; a dead owner's lock is taken over", async () => {
    const lock = join(dir, "shared.lock");
    const room = wav("long-room.wav", new Pcm().noise(120_000, 20).bytes());
    const first = new Run(room, { VOICED_LOCK: lock, VOICED_CLOCK: "real", VOICED_OWNER: "first" });
    await first.until((e) => e.ev === "ready");
    const second = new Run(room, { VOICED_LOCK: lock });
    expect(await second.exited).toBe(4);
    expect(second.of("exit")[0]).toEqual({ ev: "exit", reason: "busy", owner: "first" });
    first.proc.kill("SIGKILL");
    await first.proc.exited;
    expect(existsSync(lock)).toBe(true); // SIGKILL leaves it behind
    const third = new Run(room, { VOICED_LOCK: lock, VOICED_CLOCK: "real" });
    await third.until((e) => e.ev === "ready");
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(third.proc.pid);
    third.send({ cmd: "quit" });
    expect(await third.exited).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  test("SIGTERM releases the lock", async () => {
    const r = new Run(wav("room2.wav", new Pcm().noise(60_000, 20).bytes()), {
      VOICED_CLOCK: "real",
    });
    await r.until((e) => e.ev === "ready");
    expect(existsSync(r.lock)).toBe(true);
    r.proc.kill("SIGTERM");
    await r.exited;
    expect(r.of("exit")[0]?.reason).toBe("quit");
    expect(existsSync(r.lock)).toBe(false);
  }, 30_000);

  test("VOICED_TTS=say is refused", async () => {
    const r = new Run(wav("r3.wav", new Pcm().noise(1000, 20).bytes()), { VOICED_TTS: "say" });
    expect(await r.exited).toBe(2);
    expect(r.of("error")[0]).toMatchObject({ where: "config" });
    expect(r.of("error")[0]?.msg).toContain("never macOS say");
  }, 30_000);

  test("without --trace-text the trace holds no transcript or reply text", async () => {
    const input = wav("t.wav", conversation(["q2", 16000]));
    const r = new Run(
      input,
      { VOICED_STT: "fixture", VOICED_STT_FIXTURE: lines("t.txt", "secret transcript words") },
      replier("Hidden reply sentence."),
    );
    await r.exited;
    expect(r.of("utterance")[0]?.text).toBe("secret transcript words");
    const t = readFileSync(r.trace, "utf8");
    expect(t).not.toContain("secret");
    expect(t).not.toContain("Hidden");
    expect(t).toContain('"rms"');
  }, 30_000);
});

describe("heardPrefix", () => {
  test("the last whole sentence inside the heard characters", () => {
    expect(heardPrefix("One. Two three. Four.", 4)).toBe("One.");
    expect(heardPrefix("One. Two three. Four.", 16)).toBe("Two three.");
    expect(heardPrefix("One. Two three.", 2)).toBe("");
    const t = "I've created converseprobe.txt in the folder. It says hello.";
    expect(heardPrefix(t, t.length)).toBe("It says hello.");
    expect(heardPrefix(t, 50)).toBe("I've created converseprobe.txt in the folder.");
  });
});

describe("protocol", () => {
  test("lines split anywhere still parse; commands default safely", async () => {
    const { parseCmd } = await import("./protocol");
    const s = new LineSplitter();
    expect(s.push('{"cmd":"lis')).toEqual([]);
    expect(s.push('ten","busy":true}\n{"cmd":"stop"}\n{"cm')).toEqual([
      '{"cmd":"listen","busy":true}',
      '{"cmd":"stop"}',
    ]);
    expect(parseCmd('{"cmd":"listen","busy":true}')).toEqual({ cmd: "listen", busy: true });
    expect(parseCmd('{"cmd":"speak","id":"a","text":"x"}')).toEqual({
      cmd: "speak",
      id: "a",
      text: "x",
      after: "listen",
      barge: true,
    });
    expect(() => parseCmd('{"cmd":"exitphrase"}')).toThrow(/unknown cmd/);
  });
});

describe.skipIf(!haveFixtures())("commands while speaking", () => {
  test("a hold or listen sent while speaking replaces the speak's after", async () => {
    const input = wav("room-s.wav", new Pcm().noise(30_000, 20).bytes());
    const r = new Run(input, { VOICED_TTS_FAKE: "sentence:150" }, (e, run) => {
      if (e.ev === "ready")
        run.send({ cmd: "speak", id: "w", text: "Needs you. At the keyboard.", after: "hold" });
      if (e.ev === "speaking") run.send({ cmd: "listen", busy: true });
      if (e.ev === "state" && e.s === "armed") run.send({ cmd: "quit" });
    });
    await r.exited;
    const states = r.of("state").map((e) => e.s);
    expect(states.slice(-2)).toEqual(["speaking", "armed"]);
  }, 30_000);
});
