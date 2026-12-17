import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CHUNK_MS, DEVICE_DEFAULTS, Endpointer, type EpConfig, type EpResult } from "./endpointer";
import { MAC_DEFAULTS } from "./ep-config";
import { parseTrace, judgeTrace } from "./traces";

// The Mosaico hub checkout holds the C original and the device traces. On a
// machine without it (CI), only the synthetic cases and the local Mac traces run.
const HUB = process.env.VOICED_HUB_DIR ?? join(homedir(), "code/mosaico/projects/hub");
const APP_SHELL = join(HUB, "components/app_shell");
const DEVICE_TRACES = process.env.VOICED_EP_TRACES ?? join(APP_SHELL, "test/ep_traces");
const MAC_TRACES = join(import.meta.dir, "test/ep_traces");
const hasHub = existsSync(join(APP_SHELL, "hub_endpoint.c")) && existsSync(DEVICE_TRACES);
const hasClang = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

const ORDER: (keyof EpConfig)[] = [
  "warmupMs",
  "onsetMs",
  "minVoicedMs",
  "hangMs",
  "noSpeechMs",
  "maxMs",
  "prefixMs",
  "keepTailMs",
  "onX10",
  "offX10",
  "absOn",
  "absOff",
  "riseShift",
];

/** Feeds until a result (one listen), as ep_run.c does, and prints the same tuple. */
function tsTuple(seq: number[], cfg: Readonly<EpConfig> = DEVICE_DEFAULTS): string {
  const ep = new Endpointer(cfg);
  let r: EpResult = "more";
  for (const v of seq) {
    r = ep.feed(v);
    if (r !== "more") break;
  }
  const { start, stop } = ep.span();
  return [
    r,
    ep.tMs,
    start,
    stop,
    ep.onsetAt,
    ep.lastVoicedEnd,
    ep.floor,
    ep.peak,
    ep.judgedPeak,
  ].join(" ");
}

// mulberry32: a seeded generator for the random sequences (deterministic across runs).
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCase(r: () => number): { cfg: EpConfig | null; seq: number[] } {
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const seq: number[] = [];
  if (r() < 0.5) for (const v of [28000, 20000, 9000, 3000, 1200, 500]) seq.push(int(v / 2, v));
  const n = int(20, 900);
  let floor = int(5, 800);
  while (seq.length < n) {
    const kind = r();
    const len = int(1, 60);
    if (kind < 0.45)
      for (let i = 0; i < len; i++)
        seq.push(int(Math.floor(floor * 0.7), Math.floor(floor * 1.3) + 1));
    else if (kind < 0.8) for (let i = 0; i < len; i++) seq.push(int(300, 9000));
    else if (kind < 0.9) seq.push(int(1000, 30000));
    else floor = int(5, 800);
  }
  const cfg =
    r() < 0.35
      ? {
          warmupMs: int(0, 10) * 40,
          onsetMs: int(1, 6) * 40,
          minVoicedMs: int(1, 15) * 40,
          hangMs: int(5, 40) * 40,
          noSpeechMs: int(10, 400) * 40,
          maxMs: int(10, 400) * 40,
          prefixMs: int(0, 500),
          keepTailMs: int(0, 400),
          onX10: int(11, 50),
          offX10: int(10, 40),
          absOn: int(30, 1500),
          absOff: int(20, 400),
          riseShift: int(1, 8),
        }
      : null;
  return { cfg, seq };
}

describe.skipIf(!hasHub || !hasClang)("oracle: the C endpointer", () => {
  let dir = "";
  let bin = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ep-run-"));
    bin = join(dir, "ep_run");
    const cc = spawnSync("clang", [
      "-std=c11",
      "-O1",
      "-I",
      join(APP_SHELL, "include"),
      join(import.meta.dir, "test/ep_run.c"),
      join(APP_SHELL, "hub_endpoint.c"),
      "-o",
      bin,
    ]);
    if (cc.status !== 0) throw new Error(`clang failed: ${cc.stderr}`);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const oracle = (lines: string[]) => {
    const out = spawnSync(bin, [], { input: lines.join("\n") + "\n", maxBuffer: 64 << 20 });
    if (out.status !== 0) throw new Error(`ep_run failed: ${out.stderr}`);
    return out.stdout.toString().trimEnd().split("\n");
  };
  const cfgPrefix = (cfg: EpConfig | null) =>
    cfg ? `cfg ${ORDER.map((k) => cfg[k]).join(" ")}; ` : "";

  test("every device trace gives the same tuple", () => {
    const files = readdirSync(DEVICE_TRACES).filter((f) => f.endsWith(".rms"));
    expect(files.length).toBeGreaterThanOrEqual(19);
    const seqs = files.map((f) => parseTrace(readFileSync(join(DEVICE_TRACES, f), "utf8")).rms);
    const c = oracle(seqs.map((s) => s.join(" ")));
    seqs.forEach((s, i) => expect(`${files[i]} ${tsTuple(s)}`).toBe(`${files[i]} ${c[i]}`));
  });

  test("500 seeded random sequences give the same tuple", () => {
    const r = rng(20261217);
    const cases = Array.from({ length: 500 }, () => randomCase(r));
    const c = oracle(cases.map((k) => cfgPrefix(k.cfg) + k.seq.join(" ")));
    const results = new Set<string>();
    cases.forEach((k, i) => {
      const ts = tsTuple(k.seq, k.cfg ?? DEVICE_DEFAULTS);
      results.add(ts.split(" ")[0] ?? "");
      expect(`#${i} ${ts}`).toBe(`#${i} ${c[i]}`);
    });
    // The mix reaches every result, so parity is not only on one path.
    expect([...results].sort()).toEqual(["end", "max", "more", "none"]);
  });

  test("the Mac traces give the same tuple under the Mac config", () => {
    if (!existsSync(MAC_TRACES)) return;
    const files = readdirSync(MAC_TRACES).filter((f) => f.endsWith(".rms"));
    if (!files.length) return;
    const seqs = files.map((f) => parseTrace(readFileSync(join(MAC_TRACES, f), "utf8")).rms);
    const c = oracle(seqs.map((s) => cfgPrefix(MAC_DEFAULTS) + s.join(" ")));
    seqs.forEach((s, i) =>
      expect(`${files[i]} ${tsTuple(s, MAC_DEFAULTS)}`).toBe(`${files[i]} ${c[i]}`),
    );
  });
});

function labelRows(dir: string, cfg: Readonly<EpConfig>) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".rms"))
    .map((f) => ({ file: f, ...judgeTrace(parseTrace(readFileSync(join(dir, f), "utf8")), cfg) }));
}

describe.skipIf(!hasHub)("labels: device traces under the device config", () => {
  test("each trace meets its # expect header (xfail rows reported)", () => {
    const rows = labelRows(DEVICE_TRACES, DEVICE_DEFAULTS);
    for (const row of rows) {
      if (row.xfail) {
        console.log(
          `xfail ${row.file}: ${row.ok ? "now passes (drop the xfail header)" : "still misses"}`,
        );
        continue;
      }
      expect(`${row.file}: ${row.ok ? "ok" : row.why}`).toBe(`${row.file}: ok`);
    }
  });
});

describe("labels: Mac traces under the Mac config", () => {
  test("each committed Mac trace meets its # expect header", () => {
    if (!existsSync(MAC_TRACES)) return;
    for (const row of labelRows(MAC_TRACES, MAC_DEFAULTS)) {
      if (row.xfail) continue;
      expect(`${row.file}: ${row.ok ? "ok" : row.why}`).toBe(`${row.file}: ok`);
    }
  });
});

// Ported from components/app_shell/test/test_hub_endpoint.c, with its LCG so the
// levels match the C run.
describe("synthetic cases", () => {
  let lcg = 1;
  const rnd = (lo: number, hi: number) => {
    lcg = (Math.imul(lcg, 1103515245) + 12345) >>> 0;
    return lo + ((lcg >>> 8) % (hi - lo + 1));
  };
  const floorMs = (t: number[], ms: number) => {
    for (let i = 0; i < ms / CHUNK_MS; i++) t.push(rnd(100, 140));
  };
  const speechMs = (t: number[], ms: number) => {
    for (let i = 0; i < ms / CHUNK_MS; i++) t.push(rnd(2500, 4500));
  };
  const levelMs = (t: number[], ms: number, v: number) => {
    for (let i = 0; i < ms / CHUNK_MS; i++) t.push(v);
  };
  const run = (t: number[]) => {
    const ep = new Endpointer(DEVICE_DEFAULTS);
    let r: EpResult = "more";
    for (const v of t) {
      r = ep.feed(v);
      if (r !== "more") break;
    }
    return { ep, r, at: ep.tMs };
  };
  const noSpeech = DEVICE_DEFAULTS.noSpeechMs;
  const cap = DEVICE_DEFAULTS.maxMs;

  test("END at the exact chunk, the onset and the span", () => {
    const t: number[] = [];
    floorMs(t, 400);
    speechMs(t, 1400);
    floorMs(t, 3000);
    const { ep, r, at } = run(t);
    expect([r, at]).toEqual(["end", 2800]);
    expect([ep.onsetAt, ep.lastVoicedEnd]).toEqual([400, 1800]);
    expect(ep.span()).toEqual({ start: 100, stop: 2000 });
  });

  test("the hang edge: 960 ms of quiet is more, the 1000th ms is end", () => {
    const t: number[] = [];
    floorMs(t, 400);
    speechMs(t, 1400);
    floorMs(t, 3000);
    const ep = new Endpointer(DEVICE_DEFAULTS);
    let at960: EpResult = "more";
    let r: EpResult = "more";
    for (const v of t) {
      r = ep.feed(v);
      if (ep.tMs === 2760) at960 = r;
      if (r !== "more") break;
    }
    expect([at960, r, ep.tMs]).toEqual(["more", "end", 2800]);
  });

  test("NONE at the no-speech window's last chunk; span is the whole clip", () => {
    const t: number[] = [];
    floorMs(t, noSpeech + 2000);
    const { ep, r, at } = run(t);
    expect([r, at]).toEqual(["none", noSpeech]);
    expect(ep.span()).toEqual({ start: 0, stop: noSpeech });
  });

  test("a fan ramping 120 -> 700 then steady: no onset", () => {
    const t: number[] = [];
    for (let i = 0; i < 100; i++) t.push(120 + Math.floor((580 * i) / 100) + rnd(0, 20));
    levelMs(t, noSpeech, 700);
    const { ep, r, at } = run(t);
    expect([r, at, ep.onset]).toEqual(["none", noSpeech, false]);
  });

  test("a 120 ms burst resets and never extends the window", () => {
    const t: number[] = [];
    floorMs(t, 2000);
    speechMs(t, 120);
    floorMs(t, noSpeech);
    const ep = new Endpointer(DEVICE_DEFAULTS);
    let saw = false;
    let r: EpResult = "more";
    for (const v of t) {
      r = ep.feed(v);
      if (r !== "more") break;
      saw ||= ep.onset;
    }
    expect([saw, r, ep.tMs, ep.onset]).toEqual([true, "none", noSpeech, false]);
  });

  test("the codec-open burst is never judged; the floor seeds from its minimum", () => {
    const t = [28000, 25000, 10000, 3500, 1600, 780, 450];
    floorMs(t, noSpeech);
    const ep = new Endpointer(DEVICE_DEFAULTS);
    for (let i = 0; i < 4; i++) ep.feed(t[i] ?? 0);
    expect([ep.floor, ep.warmPeak, ep.onset]).toEqual([3500, 28000, false]);
    const res = run(t);
    expect(res.r).toBe("none");
    expect(res.ep.onset).toBe(false);
    expect(res.ep.judgedPeak).toBeLessThan(200);
  });

  test("MAX a whole cap after the onset", () => {
    const t: number[] = [];
    floorMs(t, 400);
    speechMs(t, cap + 2000);
    const { ep, r, at } = run(t);
    expect([r, ep.onsetAt, at]).toEqual(["max", 400, 400 + cap]);
    expect(ep.span()).toEqual({ start: 100, stop: 400 + cap });
  });

  test("a late start keeps a whole turn; one chunk later is NONE", () => {
    const late = noSpeech - DEVICE_DEFAULTS.onsetMs;
    let t: number[] = [];
    floorMs(t, late);
    speechMs(t, cap + 2000);
    let res = run(t);
    expect([res.r, res.ep.onsetAt, res.at]).toEqual(["max", late, late + cap]);
    const sp = res.ep.span();
    expect(sp.stop - sp.start).toBe(DEVICE_DEFAULTS.prefixMs + cap);
    t = [];
    floorMs(t, late + CHUNK_MS);
    speechMs(t, 2000);
    res = run(t);
    expect([res.r, res.at]).toEqual(["none", noSpeech]);
  });

  test("a late start then a normal question ends inside the cap", () => {
    const t: number[] = [];
    floorMs(t, 14000);
    speechMs(t, 3000);
    floorMs(t, 2000);
    const { r, at } = run(t);
    expect([r, at]).toEqual(["end", 18000]);
  });

  test("hysteresis: chatter between off and on stays voiced", () => {
    const t: number[] = [];
    floorMs(t, 400);
    speechMs(t, 400);
    levelMs(t, 2000, 300);
    floorMs(t, 2000);
    const { r, at } = run(t);
    expect([r, at]).toEqual(["end", 3800]);
  });

  test("a 600 ms pause mid-sentence gives one END", () => {
    const t: number[] = [];
    floorMs(t, 400);
    speechMs(t, 600);
    floorMs(t, 600);
    speechMs(t, 800);
    floorMs(t, 2000);
    const { r, at } = run(t);
    expect([r, at]).toEqual(["end", 3400]);
  });

  test("a lone click in the hang does not hold the turn; two voiced chunks resume it", () => {
    let t: number[] = [];
    floorMs(t, 400);
    speechMs(t, 1400);
    floorMs(t, 480);
    levelMs(t, 40, 3000);
    floorMs(t, 2000);
    let res = run(t);
    expect([res.r, res.at]).toEqual(["end", 2800]);
    t = [];
    floorMs(t, 400);
    speechMs(t, 1400);
    floorMs(t, 480);
    speechMs(t, 80);
    floorMs(t, 2000);
    res = run(t);
    expect([res.r, res.at]).toEqual(["end", 3360]);
    expect(res.ep.feed(5000)).toBe("end");
  });
});
