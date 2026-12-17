import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isInterruption } from "./protocol";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "./voiced";
import { MAC_DEFAULTS } from "./ep-config";
import { Pcm } from "./test/synth";

const VOICED = join(import.meta.dir, "voiced.ts");
let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "voiced-test-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => {
  const r = spawnSync("bun", [VOICED, ...args], { env: { ...process.env, VOICED_INPUT: "" } });
  return { code: r.status, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("isInterruption", () => {
  test("two real words, or stop or wait; hums and nods are not", () => {
    for (const t of ["Can you", "Okay, so what", "Stop.", "wait", "uh wait"])
      expect(isInterruption(t)).toBe(true);
    for (const t of ["", "Mm.", "Yeah, okay.", "Mm-hmm.", "Uh, what?"])
      expect(isInterruption(t)).toBe(false);
  });
});

describe("parseArgs", () => {
  test("flags win over env; env fills the rest; --ep overrides the Mac config", () => {
    const o = parseArgs(["--measure", "3", "--ep", "abs_on=420,hang_ms=900"], {
      VOICED_INPUT: "x.wav",
      VOICED_CLOCK: "fast",
    });
    expect(o.input).toBe("x.wav");
    expect(o.clock).toBe("fast");
    expect(o.measure).toBe(3);
    expect(o.ep.absOn).toBe(420);
    expect(o.ep.hangMs).toBe(900);
    expect(o.ep.absOff).toBe(MAC_DEFAULTS.absOff);
    expect(parseArgs([], {}).input).toBe("mic:MacBook Pro Microphone");
  });
  test("refuses unknown flags and bad values", () => {
    expect(() => parseArgs(["--nope", "1"], {})).toThrow(/unknown flag/);
    expect(() => parseArgs(["--clock", "slow"], {})).toThrow(/clock/);
    expect(() => parseArgs(["--ep", "abs_on=-1"], {})).toThrow(/override/);
    expect(() => parseArgs(["--measure", "0"], {})).toThrow(/seconds/);
  });
});

describe("--measure", () => {
  test("prints an .rms trace of a WAV input, numbers only", () => {
    const f = join(dir, "a.wav");
    writeFileSync(f, new Pcm().noise(1000, 30).tone(1000, 1500).bytes());
    const r = run("--measure", "60", "--input", f, "--clock", "fast");
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines[0]).toStartWith("# source: voiced --measure 60 ");
    const nums = lines.slice(1).map(Number);
    expect(nums.length).toBe(50);
    expect(nums.every(Number.isInteger)).toBe(true);
    expect(nums[5]).toBeLessThan(60);
    expect(nums[40]).toBeGreaterThan(1400);
  });

  test("stops at the requested length", () => {
    const f = join(dir, "b.wav");
    writeFileSync(f, new Pcm().noise(5000, 30).bytes());
    const r = run("--measure", "1", "--input", f, "--clock", "fast", "--summary");
    expect(r.code).toBe(0);
    const s = JSON.parse(r.out);
    expect(s.ev).toBe("measure");
    expect(s.chunks).toBe(25);
    expect(s.micSilent).toBe(false);
    expect(s.ep.abs_on).toBe(MAC_DEFAULTS.absOn);
  });

  test("all-zero input is mic_silent: exit 3 with the permission hint", () => {
    const f = join(dir, "z.wav");
    writeFileSync(f, new Pcm().zeros(4000).bytes());
    const r = run("--measure", "4", "--input", f, "--clock", "fast", "--summary");
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out).micSilent).toBe(true);
    expect(r.err).toContain("microphone permission");
  });

  test("a missing input reports a capture error", () => {
    const r = run("--measure", "1", "--input", join(dir, "nope.wav"));
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ev: "error", where: "capture" });
  });
});
