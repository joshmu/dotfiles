// The speech engines voiced uses, all in this folder: STT (stt.ts: Handy
// Parakeet, then whisper-cli), TTS (tts.ts + tts_worker.py: the warm Phonon
// Harper worker) and speakable() (speech-text.ts).
//
// VOICED_TTS: phonon (default) | kokoro | fixture | silence. macOS `say` and the
// cold Kokoro script are refused. VOICED_STT=fixture reads one transcript per
// utterance, in order, from the lines of VOICED_STT_FIXTURE (tests).
import { existsSync, readFileSync } from "node:fs";
import { speakable } from "./speech-text";
import { transcribe } from "./stt";
import { pcmStream, setLogger } from "./tts";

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

/** The engines for this environment. Throws ConfigError on a refused VOICED_TTS. */
export async function loadEngines(env: Record<string, string | undefined>): Promise<Engines> {
  const tts = ttsEngine(env);
  // tts.ts reads VOICED_TTS on each call, so the checked value is the one it sees.
  process.env.VOICED_TTS = tts;
  setLogger((m) => process.stderr.write(`voiced: ${m}\n`));
  const stt: Stt =
    env.VOICED_STT === "fixture"
      ? fixtureStt(env.VOICED_STT_FIXTURE ?? "")
      : { engine: "handy", transcribe: (w) => transcribe(w) };
  return { stt, tts, pcmStream, speakable };
}
