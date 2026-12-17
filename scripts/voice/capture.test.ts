import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  CHUNK_BYTES,
  chunker,
  ffmpegArgv,
  isAllZero,
  openCapture,
  rms,
  SilenceProbe,
  wavPcm,
} from "./capture";
import { Pcm } from "./test/synth";

const HUB = process.env.VOICED_HUB_DIR ?? join(homedir(), "code/mosaico/projects/hub");
const Q1 = join(HUB, "bridge/fixtures/conv/q1.wav");
const EP_TRACE = join(HUB, "scripts/ep_trace.py");

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "voice-capture-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function drain(input: string) {
  const cap = openCapture(input, "fast");
  const out: number[] = [];
  for (let c = await cap.next(); c; c = await cap.next()) out.push(rms(c));
  return out;
}

describe("rms and chunks", () => {
  test("rms of a known chunk truncates like the C", () => {
    const c = new Uint8Array(CHUNK_BYTES);
    const v = new DataView(c.buffer);
    for (let i = 0; i < 640; i++) v.setInt16(i * 2, i % 2 ? 1000 : -1000, true);
    expect(rms(c)).toBe(1000);
    v.setInt16(0, 1001, true);
    expect(rms(c)).toBe(1000); // sqrt slightly over 1000, truncated
    expect(rms(new Uint8Array(0))).toBe(0);
  });

  test("a WAV input gives 1280-byte chunks and drops the partial tail", async () => {
    const f = join(dir, "tone.wav");
    writeFileSync(f, new Pcm().tone(1000, 2000).zeros(30).bytes());
    const levels = await drain(f);
    expect(levels.length).toBe(25); // 1030 ms -> 25 whole chunks
    expect(levels[3]).toBeGreaterThan(1900);
    expect(levels[3]).toBeLessThan(2100);
  });

  test("wavPcm refuses other formats", () => {
    const bad = new Pcm().zeros(100).bytes();
    new DataView(bad.buffer).setUint32(24, 44100, true);
    expect(() => wavPcm(bad, "bad.wav")).toThrow(/16 kHz mono s16/);
    expect(() => wavPcm(new Uint8Array(20), "x")).toThrow(/RIFF/);
  });

  test.skipIf(!existsSync(Q1) || !existsSync(EP_TRACE))(
    "matches the device trace tool on a bridge fixture",
    async () => {
      const py = spawnSync("python3", [EP_TRACE, "rms", Q1])
        .stdout.toString()
        .trim()
        .split(" ")
        .map(Number);
      expect(await drain(Q1)).toEqual(py);
    },
  );

  test("the mic path re-cuts a child's stdout into whole chunks", async () => {
    const f = join(dir, "raw.s16");
    const pcm = new Pcm().tone(2000, 1500).bytes().slice(44);
    writeFileSync(f, pcm);
    // dd in odd-sized blocks, so chunks straddle reads.
    const child = spawn("sh", ["-c", `dd if='${f}' bs=999 2>/dev/null`], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cap = chunker("mic:test", child);
    let n = 0;
    for (let c = await cap.next(); c; c = await cap.next()) {
      expect(c.byteLength).toBe(CHUNK_BYTES);
      n++;
    }
    expect(n).toBe(50);
  });

  test("ffmpeg reads the named device as 16 kHz mono s16le", () => {
    expect(ffmpegArgv("MacBook Pro Microphone").join(" ")).toBe(
      "ffmpeg -hide_banner -loglevel error -f avfoundation -i :MacBook Pro Microphone -ac 1 -ar 16000 -f s16le -",
    );
  });
});

describe("mic_silent", () => {
  test("2 s of exact zeros decides silent; any signal decides not", () => {
    const zero = new Uint8Array(CHUNK_BYTES);
    expect(isAllZero(zero)).toBe(true);
    const p = new SilenceProbe();
    for (let i = 0; i < 49; i++) expect(p.feed(zero)).toBeNull();
    expect(p.feed(zero)).toBe(true);
    const q = new SilenceProbe();
    q.feed(zero);
    const one = new Uint8Array(CHUNK_BYTES);
    one[100] = 1;
    expect(q.feed(one)).toBe(false);
    expect(q.feed(zero)).toBe(false);
  });
});

describe("file pacing", () => {
  test("a real-clock file read after a pause does not burst", async () => {
    const { openCapture } = await import("./capture");
    const { Pcm } = await import("./test/synth");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const f = join(mkdtempSync(join(tmpdir(), "pace-")), "p.wav");
    writeFileSync(f, new Pcm().noise(2000, 20).bytes());
    const cap = openCapture(f, "real");
    await cap.next();
    await Bun.sleep(400);
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) await cap.next();
    expect(performance.now() - t0).toBeGreaterThan(120);
    cap.close();
  });
});
