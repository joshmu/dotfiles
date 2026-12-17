// Local speech-to-text for one whole utterance (a 16 kHz mono WAV on disk).
// Order: Handy's headless CLI (Parakeet), then whisper-cli. VOICED_HANDY_BIN,
// VOICED_WHISPER_BIN and VOICED_WHISPER_MODEL override where they live. Fixture
// transcripts for tests are handled by the loader (index.ts), never here.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SttResult {
  text: string;
  engine: "handy" | "whisper";
  ms: number;
}

const HANDY = process.env.VOICED_HANDY_BIN ?? "/Applications/Handy.app/Contents/MacOS/handy";
const WHISPER = process.env.VOICED_WHISPER_BIN ?? "/opt/homebrew/bin/whisper-cli";
const TIMEOUT_MS = 30_000;

async function run(cmd: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out };
}

/** Handy prints one JSON object on stdout (logs go to stderr); take the last line that parses. */
export function parseHandy(out: string): string | null {
  for (const line of out.trim().split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line);
      if (typeof j.text === "string") return j.text;
    } catch {}
  }
  return null;
}

function whisperModel(): string | null {
  const candidates = [
    process.env.VOICED_WHISPER_MODEL,
    join(homedir(), "Library/Application Support/superwhisper/ggml-small.en.bin"),
    join(homedir(), "Library/Application Support/superwhisper/ggml-large-v3-turbo.bin"),
  ];
  return candidates.find((p): p is string => !!p && existsSync(p)) ?? null;
}

async function handy(wav: string): Promise<string | null> {
  if (!existsSync(HANDY)) return null;
  const { code, out } = await run([HANDY, "-f", wav, "--json"]);
  return code === 0 ? parseHandy(out) : null;
}

async function whisper(wav: string): Promise<string | null> {
  const model = whisperModel();
  if (!existsSync(WHISPER) || !model) return null;
  const { code, out } = await run([WHISPER, "-m", model, "-f", wav, "-nt", "-np", "-l", "en"]);
  if (code !== 0) return null;
  // whisper marks silence with bracketed tags like [BLANK_AUDIO]
  return out
    .replace(/\[[A-Z_ ]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function transcribe(wav: string): Promise<SttResult> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const h = await handy(wav).catch(() => null);
  if (h !== null) return { text: h.trim(), engine: "handy", ms: ms() };
  const w = await whisper(wav).catch(() => null);
  if (w !== null) return { text: w, engine: "whisper", ms: ms() };
  throw new Error("no speech-to-text engine succeeded");
}
