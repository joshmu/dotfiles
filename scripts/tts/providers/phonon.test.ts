import { describe, test, expect } from "bun:test";
import { existsSync } from "fs";
import { execSync } from "child_process";

const script = `${import.meta.dir}/phonon.py`;

// phonon.py uses a `uv run --script` shebang. Skip if uv is missing
// (e.g. on a fresh CI runner) so contract tests don't false-alarm.
function hasUv(): boolean {
  try {
    execSync("command -v uv", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const uvAvailable = hasUv();

async function runScript(
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn([script, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
}

describe("phonon provider — contract tests", () => {
  test.skipIf(!uvAvailable)("empty text → exit 0, no stdout", async () => {
    const r = await runScript();
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  test.skipIf(!uvAvailable)(
    "unknown voice → exit non-zero, no stdout",
    async () => {
      const r = await runScript(["hello world"], {
        TTS_PROVIDER_CONFIG: JSON.stringify({ voice: "no-such-voice-xyz" }),
      });
      expect(r.code).not.toBe(0);
      expect(r.stdout.trim()).toBe("");
    },
    60000,
  );

  test("synthesizes a wav (gated by PHONON_INTEGRATION=1)", async () => {
    if (process.env.PHONON_INTEGRATION !== "1") return; // skip
    const r = await runScript(["hello phonon integration test"]);
    expect(r.code).toBe(0);
    const path = r.stdout.trim().split("\n").pop()!;
    expect(path).toMatch(/^\/.*phonon-.+\.wav$/);
    expect(existsSync(path)).toBe(true);
  }, 60000);
});
