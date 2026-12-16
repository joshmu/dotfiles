import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync, spawnSync } from "child_process";

const swiftrun = `${import.meta.dir}/swiftrun.sh`;
const hasSwiftc = spawnSync("sh", ["-c", "command -v swiftc"]).status === 0;

let dir = "";
let cache = "";
const run = (src: string, env: Record<string, string> = {}) =>
  spawnSync(swiftrun, [src], { env: { ...process.env, SWIFTRUN_CACHE: cache, ...env } }).status;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "swiftrun-test-"));
  cache = join(dir, "cache");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Mute detectors rely on the exit code: 0 = mute. These pin that swiftrun
// passes it through on a cold build, a cache hit, after an edit, and when it
// has to fall back to `swift <file>`.
describe.skipIf(!hasSwiftc)("swiftrun.sh", () => {
  test("passes the exit code through, builds once, rebuilds on edit", () => {
    const src = join(dir, "probe.swift");
    writeFileSync(src, "import Foundation\nexit(0)\n");
    expect(run(src)).toBe(0); // cold build
    expect(run(src)).toBe(0); // cache hit
    writeFileSync(src, "import Foundation\nexit(3)\n");
    const future = new Date(Date.now() + 5000);
    utimesSync(src, future, future); // newer than the cached binary
    expect(run(src)).toBe(3);
  }, 60000);

  test("restoring an older copy with an older mtime runs the restored code", () => {
    const src = join(dir, "restore.swift");
    writeFileSync(src, "import Foundation\nexit(5)\n");
    expect(run(src)).toBe(5);
    writeFileSync(src, "import Foundation\nexit(6)\n");
    const past = new Date(Date.now() - 86400000);
    utimesSync(src, past, past); // older than the cached binary (cp -p, backup restore)
    expect(run(src)).toBe(6);
  }, 60000);

  test("same file name in two folders never shares a binary", () => {
    for (const [sub, code] of [
      ["a", 0],
      ["b", 4],
    ] as const) {
      execSync(`mkdir -p ${join(dir, sub)}`);
      writeFileSync(join(dir, sub, "same.swift"), `import Foundation\nexit(${code})\n`);
    }
    expect(run(join(dir, "a", "same.swift"))).toBe(0);
    expect(run(join(dir, "b", "same.swift"))).toBe(4);
    expect(run(join(dir, "a", "same.swift"))).toBe(0);
  }, 60000);

  test("falls back to swift <file> when the cache can't be written", () => {
    const src = join(dir, "fallback.swift");
    writeFileSync(src, "import Foundation\nexit(0)\n");
    expect(run(src, { SWIFTRUN_CACHE: "/nonexistent/swiftrun-cache" })).toBe(0);
  }, 60000);
});
