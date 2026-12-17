import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sweep, table, type NamedTrace } from "./sweep";
import { autoLabel, formatTrace, judgeTrace, padFloor, parseTrace } from "./traces";
import { MAC_DEFAULTS } from "./ep-config";
import { CHUNK_MS } from "./endpointer";
import { clipPath, haveFixtures } from "./test/make-fixtures";
import { Pcm } from "./test/synth";

const level = (n: number, v: number) => Array.from({ length: n }, (_, i) => v + (i % 3));
const named = (name: string, headers: Record<string, string>, rms: number[]): NamedTrace => ({
  name,
  trace: parseTrace(formatTrace(headers, rms)),
});

describe("autoLabel", () => {
  test("labels the speech run and expects END a hang after it", () => {
    const rms = [
      ...level(25, 20),
      ...level(30, 900),
      ...level(10, 25),
      ...level(20, 1200),
      ...level(60, 20),
    ];
    const l = autoLabel(rms, 1000);
    expect(l?.speech).toEqual({ start: 25 * CHUNK_MS, stop: 85 * CHUNK_MS });
    expect(l?.expect).toBe(`end@${3400 + 1000 - 80}..${3400 + 1000 + 400}`);
    // The label agrees with the endpointer on such a clip.
    const t = parseTrace(
      formatTrace({ expect: l!.expect, speech: `${l!.speech.start}..${l!.speech.stop}` }, rms),
    );
    expect(judgeTrace(t, MAC_DEFAULTS).ok).toBe(true);
  });
  test("labels only the first cluster: a later blip or a pause past the hang is another turn", () => {
    const rms = [...level(25, 20), ...level(12, 800), ...level(60, 20), 300, 300, ...level(40, 20)];
    const l = autoLabel(rms, 1000)!;
    expect(l.speech).toEqual({ start: 25 * CHUNK_MS, stop: 37 * CHUNK_MS });
    expect(l.clusters).toBe(2);
    expect(l.truncated).toBe(false);
  });
  test("flags a clip that ends mid-speech (a late start)", () => {
    const l = autoLabel([...level(150, 20), ...level(30, 700), 90, 20], 1000)!;
    expect(l.truncated).toBe(true);
    expect(l.floor).toBeLessThan(30);
  });
  test("ignores a lone click and returns null for the room", () => {
    expect(autoLabel([...level(40, 20), 3000, ...level(40, 20)], 1000)).toBeNull();
  });
  test("padFloor jitters around the tail median like ep_trace.py", () => {
    const pad = padFloor([50, 50, 50], 400);
    expect(pad.length).toBe(10);
    expect(pad.every((v) => v >= 40 && v <= 60)).toBe(true);
  });
});

describe("sweep", () => {
  test("picks the middle of the passing abs_on run; none when traces conflict", () => {
    const speech = [...level(20, 20), ...level(40, 900), ...level(60, 20)];
    const l = autoLabel(speech, 1000)!;
    const traces = [
      named("macbook-room.rms", { expect: "none" }, level(400, 30)),
      named(
        "macbook-typing.rms",
        { expect: "none" },
        level(400, 30).map((v, i) => (i % 10 < 4 ? 300 : v)),
      ),
      named(
        "macbook-speech-1.rms",
        { expect: l.expect, speech: `${l.speech.start}..${l.speech.stop}` },
        speech,
      ),
      named("macbook-x.rms", { expect: "none", xfail: "known" }, level(100, 5000)),
    ];
    const res = sweep(traces);
    expect(res.skipped).toEqual(["macbook-x.rms"]);
    // Typing at 300 for 160 ms needs abs_on >= 300; speech at 900-902 needs abs_on <= 900.
    expect(res.range).toEqual({ lo: 300, hi: 900 });
    expect(res.pick?.absOn).toBe(600);
    expect(res.pick && res.pick.absOff < res.pick.absOn).toBe(true);
    expect(table(res)).toContain("| abs_on | passing abs_off |");
    const loud = named(
      "macbook-typing-2.rms",
      { expect: "none" },
      level(400, 30).map((v, i) => (i % 20 < 8 ? 2000 : v)),
    );
    expect(sweep([...traces, loud]).pick).toBeNull();
  });
});

// The whole guided run on a synthetic fixture laid out on the session's own
// schedule: fast clock, no prompts, no playback.
// The spoken clips are the Phonon-rendered test fixtures.
describe.skipIf(!haveFixtures())("measure-session (fast, file input)", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "voice-session-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("writes labelled traces and picks thresholds", () => {
    const p = new Pcm(3).noise(3000, 25).noise(25000, 25);
    const clips = ["q1", "pause", "yes", "q2", "q1", "q2"] as const;
    for (const c of clips) {
      const start = p.ms;
      p.noise(1600, 25);
      if (c === "pause")
        p.wav(clipPath("pause-a"), 0.3).noise(600, 25).wav(clipPath("pause-b"), 0.3);
      else p.wav(clipPath(c), 0.3);
      p.noise(9000 - (p.ms - start), 25);
    }
    p.clicks(25000, 25, 350);
    p.noise(2 * (5000 + 300 + 8000) + 500, 25);
    const wav = join(dir, "session.wav");
    writeFileSync(wav, p.bytes());
    const out = join(dir, "traces");
    const r = spawnSync(
      "bun",
      [
        join(import.meta.dir, "measure-session.ts"),
        "--input",
        wav,
        "--clock",
        "fast",
        "--yes",
        "--out",
        out,
      ],
      { env: { ...process.env, VOICED_SINK: "null" } },
    );
    const text = r.stdout.toString();
    expect(r.status).toBe(0);
    const files = readdirSync(out).sort();
    expect(files).toContain("macbook-room.rms");
    expect(files).toContain("macbook-typing.rms");
    expect(files).toContain("macbook-tail-2.rms");
    expect(files).toContain("macbook-reply-1.levels");
    expect(files.filter((f) => f.startsWith("macbook-speech-")).length).toBe(6);
    const s1 = readFileSync(join(out, "macbook-speech-1.rms"), "utf8");
    expect(s1).toMatch(/# expect: end@\d+\.\.\d+/);
    expect(s1).toMatch(/# label: auto/);
    expect(text).toMatch(/Mac thresholds: abs_on=\d+ abs_off=\d+/);
    // Numbers only: every non-header line is an integer.
    for (const f of files) {
      for (const line of readFileSync(join(out, f), "utf8").trim().split("\n")) {
        if (!line.startsWith("#")) expect(line).toMatch(/^\d+$/);
      }
    }
  }, 60000);
});
