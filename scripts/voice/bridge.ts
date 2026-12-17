// The speech engines voiced borrows from the Mosaico bridge by path: STT
// (stt.ts: Handy Parakeet, then whisper-cli), TTS (tts.ts + tts_worker.py: the
// warm Phonon Harper worker) and speakable() (speech-text.ts). The path is a
// variable (VOICED_BRIDGE_DIR), so tsc never follows it into the bridge; the
// small interfaces below type what is used.
//
// VOICED_TTS: phonon (default) | kokoro | fixture | silence. macOS `say` and the
// cold Kokoro script are refused. VOICED_STT=fixture reads one transcript per
// utterance, in order, from the lines of VOICED_STT_FIXTURE (tests).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The hub checkout when it exists (personal Mac), else the installed copy that
// Macs without the hub repo carry (~/.local/share/mosaico/bridge).
const REPO_BRIDGE = join(homedir(), "code/mosaico/projects/hub/bridge");
const INSTALLED_BRIDGE = join(homedir(), ".local/share/mosaico/bridge");

export const bridgeDir = (env: Record<string, string | undefined> = process.env) =>
  env.VOICED_BRIDGE_DIR ||
  (existsSync(join(REPO_BRIDGE, "stt.ts")) || !existsSync(join(INSTALLED_BRIDGE, "stt.ts"))
    ? REPO_BRIDGE
    : INSTALLED_BRIDGE);

export const TTS_ENGINES = ["phonon", "kokoro", "fixture", "silence"] as const;
export type TtsEngine = (typeof TTS_ENGINES)[number];

export interface Stt {
  readonly engine: string;
  transcribe(wav: string): Promise<{ text: string; engine: string; ms: number }>;
}

export interface Engines {
  stt: Stt;
  tts: TtsEngine;
  pcmStream(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array>;
  speakable(text: string): string;
}

export class ConfigError extends Error {}

export function ttsEngine(env: Record<string, string | undefined>): TtsEngine {
  const e = env.VOICED_TTS || "phonon";
  if (!(TTS_ENGINES as readonly string[]).includes(e)) {
    throw new ConfigError(
      `VOICED_TTS=${e} is refused: use ${TTS_ENGINES.join(", ")} (never macOS say)`,
    );
  }
  return e as TtsEngine;
}

/** Transcripts from a file, one line per utterance, in order; "" once they run out. */
export function fixtureStt(file: string): Stt {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  let i = 0;
  return {
    engine: "fixture",
    async transcribe() {
      const text = (lines[i++] ?? "").trim();
      return { text, engine: "fixture", ms: 0 };
    },
  };
}

/** Loads the bridge modules. Throws ConfigError naming a missing path. */
export async function loadEngines(env: Record<string, string | undefined>): Promise<Engines> {
  const tts = ttsEngine(env);
  const dir = bridgeDir(env);
  for (const f of ["stt.ts", "tts.ts", "speech-text.ts"]) {
    if (!existsSync(join(dir, f))) {
      throw new ConfigError(`bridge module ${join(dir, f)} not found (set VOICED_BRIDGE_DIR)`);
    }
  }
  // tts.ts reads BRIDGE_TTS on each call and its worker command at import.
  process.env.BRIDGE_TTS = tts;
  const text = (await import(join(dir, "speech-text.ts"))) as { speakable(t: string): string };
  const ttsMod = (await import(join(dir, "tts.ts"))) as {
    pcmStream(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array>;
    setLogger(fn: (msg: string) => void): void;
  };
  ttsMod.setLogger((m) => process.stderr.write(`voiced: ${m}\n`));
  let stt: Stt;
  if (env.VOICED_STT === "fixture") {
    stt = fixtureStt(env.VOICED_STT_FIXTURE ?? "");
  } else {
    const mod = (await import(join(dir, "stt.ts"))) as {
      transcribe(wav: string): Promise<{ text: string; engine: string; ms: number }>;
    };
    stt = { engine: "handy", transcribe: (w) => mod.transcribe(w) };
  }
  return { stt, tts, pcmStream: ttsMod.pcmStream, speakable: text.speakable };
}
