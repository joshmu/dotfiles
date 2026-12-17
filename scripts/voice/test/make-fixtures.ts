#!/usr/bin/env bun
// Renders the spoken test clips with the Phonon worker (the bridge's tts.ts,
// voice Harper), never macOS `say`, and writes them as 16 kHz mono WAVs to
// test/fixtures/. The conversation fixtures the tests play are spliced from
// these clips at test time (conversation()), so only the short clips are kept.
//
//   bun test/make-fixtures.ts            render any missing clip
//   bun test/make-fixtures.ts --force    render them all again
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeDir } from "../bridge";
import { wavHeader, wavPcm } from "../capture";
import { Pcm } from "./synth";

export const FIXTURES = join(import.meta.dir, "fixtures");

/** Each clip's text: what Phonon says, and what STT should hear back. */
export const CLIPS = {
  q1: "What is two plus two?",
  q2: "And times three?",
  "pause-a": "Tell me the time",
  "pause-b": "in London, please.",
  yes: "Yes.",
  stop: "Stop.",
  write: "Create a file called converse probe dot t x t, containing the word hello.",
} as const;
export type Clip = keyof typeof CLIPS;

export const clipPath = (c: Clip) => join(FIXTURES, `${c}.wav`);

/** The room between turns: low noise, never exact zeros (those read as a denied mic). */
export const ROOM_RMS = 20;

/** Splices clips and room into one input file. Numbers are ms of room; "pause"
 * is "Tell me the time" + 600 ms + "in London, please." */
export function conversation(parts: (Clip | "pause" | number)[], seed = 7): Uint8Array {
  const p = new Pcm(seed).noise(400, ROOM_RMS);
  for (const part of parts) {
    if (typeof part === "number") p.noise(part, ROOM_RMS);
    else if (part === "pause")
      p.wav(clipPath("pause-a")).noise(600, ROOM_RMS).wav(clipPath("pause-b"));
    else p.wav(clipPath(part));
  }
  return p.bytes();
}

/** Cuts the engine's leading and trailing silence (keeping 40 ms), so the room
 * spliced between clips is the whole gap. */
export function trimSilence(pcm: Uint8Array, threshold = 200): Uint8Array {
  const v = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const n = pcm.byteLength >> 1;
  const loud = (i: number) => Math.abs(v.getInt16(i * 2, true)) > threshold;
  let a = 0;
  while (a < n && !loud(a)) a++;
  let b = n - 1;
  while (b > a && !loud(b)) b--;
  const keep = 640;
  return pcm.slice(Math.max(0, a - keep) * 2, Math.min(n, b + 1 + keep) * 2);
}

export const haveFixtures = () => Object.keys(CLIPS).every((c) => existsSync(clipPath(c as Clip)));

async function main() {
  const force = process.argv.includes("--force");
  process.env.BRIDGE_TTS = "phonon";
  const tts = (await import(join(bridgeDir(), "tts.ts"))) as {
    synthesize(text: string, out: string, signal: AbortSignal): Promise<{ ms: number }>;
  };
  mkdirSync(FIXTURES, { recursive: true });
  for (const [name, text] of Object.entries(CLIPS)) {
    const out = clipPath(name as Clip);
    if (existsSync(out) && !force) continue;
    const r = await tts.synthesize(text, out, AbortSignal.timeout(120_000));
    const pcm = trimSilence(wavPcm(new Uint8Array(readFileSync(out)), out));
    writeFileSync(out, Buffer.concat([wavHeader(pcm.length), pcm]));
    console.log(`${name}: ${r.ms} ms to render "${text}", ${pcm.length / 32} ms kept`);
  }
  process.exit(0); // the worker idles for 10 minutes otherwise
}

if (import.meta.main) await main();
